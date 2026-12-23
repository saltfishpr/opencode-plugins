import { diagnosticLine, type CardDocument, type EvaluateResponse } from "../shared/display";
import { isBindingName, type InputValue, type OpenUIInputs } from "../shared/inputs";
import type { Located } from "./history";
import { sha256, type createPersistence } from "./persistence";
import { MAX_RETRIES, retryDelay } from "./retry";

interface CardServices {
  current(): boolean;
  changed(): void;
  evaluate(inputs: OpenUIInputs): Promise<EvaluateResponse>;
  storage: ReturnType<typeof createPersistence>;
  online(): boolean;
  retry(delaySeconds: number, run: () => void): () => void;
}

const notices: Readonly<Record<string, string>> = {
  rpc_protocol: "errors.protocol",
  rpc_network: "status.offline",
  rpc_missing: "errors.missingPlugin",
  rpc_permission: "errors.permission",
  rpc_unauthorized: "errors.unauthorized",
  rpc_error: "errors.rpc",
  syntax: "errors.syntax",
  invalid_program: "errors.invalidProgram",
  invalid_component: "errors.invalidComponent",
  invalid_root: "errors.invalidRoot",
  invalid_argument: "errors.invalidArgument",
  invalid_value: "errors.invalidValue",
  invalid_domain: "errors.invalidDomain",
  invalid_rule: "errors.invalidRule",
  sensitive_binding: "errors.sensitiveBinding",
  unknown_binding: "errors.unknownBinding",
  unknown_reference: "errors.unknownReference",
  duplicate_declaration: "errors.duplicateDeclaration",
  reserved_name: "errors.reservedName",
  cycle: "errors.cycle",
  limit: "errors.limit",
  evaluation_failed: "errors.evaluation",
};

const inputFailures = new Set(["invalid_value", "invalid_domain", "invalid_argument", "unknown_binding"]);

function savedInputs(inputs: OpenUIInputs, document: CardDocument, remember: boolean) {
  if (remember) return inputs;
  // Use the compiler's allowlist across all aliases, including controls absent from this render.
  const keys = new Set(document.rememberable);
  return Object.fromEntries(Object.entries(inputs).filter(([binding]) => keys.has(binding)));
}

function detail(error: unknown) {
  return diagnosticLine(error instanceof Error ? error.message : String(error));
}

export class CardSession {
  readonly sourceRevision: string;
  committed: OpenUIInputs = {};
  desired: OpenUIInputs = {};
  revision = 0;
  phase: "idle" | "pending" | "ready" | "failed" = "idle";
  document?: CardDocument;
  notice?: string;
  diagnostic?: string;
  retryable = false;
  restoreOffered = false;
  rememberInputs = false;
  private nextRemember?: boolean;
  private busy = false;
  private dirty = false;
  private loaded = false;
  private restored = false;
  private retryAttempts = 0;
  private retryCancel?: () => void;
  private givenUp = false;

  readonly located: Located;
  private readonly services: CardServices;

  constructor(located: Located, services: CardServices) {
    this.located = located;
    this.services = services;
    this.sourceRevision = sha256(located.source);
  }

  get viewPhase() {
    return this.phase === "failed" && this.retryable && !this.givenUp && this.nextRemember === undefined
      ? "pending"
      : this.phase;
  }

  get canChangeRemember() {
    return !!this.document && !this.busy;
  }

  private cancelRetry() {
    this.retryCancel?.();
    this.retryCancel = undefined;
  }

  private scheduleRetry() {
    this.cancelRetry();
    if ((!this.services.online() && this.nextRemember === undefined) || this.retryAttempts >= MAX_RETRIES) {
      this.givenUp = this.retryAttempts >= MAX_RETRIES;
      return;
    }
    this.givenUp = false;
    this.retryAttempts++;
    this.retryCancel = this.services.retry(retryDelay(this.retryAttempts), () => {
      this.retryCancel = undefined;
      if (this.services.current()) void this.update();
    });
  }

  dispose() {
    this.cancelRetry();
  }

  async update(): Promise<void> {
    const { current, storage, changed } = this.services;
    if (!current() || this.busy) return;
    this.busy = true;
    this.cancelRetry();
    const revision = this.revision;
    const fresh = () => current() && this.revision === revision;
    this.phase = "pending";
    this.notice = undefined;
    this.diagnostic = undefined;
    this.retryable = false;
    this.restoreOffered = false;
    changed();
    let failure = "errors.load";
    let retryable = false;
    let restore = false;
    try {
      if (!this.loaded) {
        const loaded = await storage.load(this.located.address, this.sourceRevision);
        if (!fresh()) return;
        if (loaded.kind === "corrupt") {
          restore = true;
          failure = "errors.savedInputs";
          throw new Error(loaded.detail);
        }
        if (loaded.kind === "error") {
          failure = "errors.load";
          throw new Error(loaded.detail);
        }
        this.loaded = true;
        this.restored = loaded.kind === "ok";
        this.desired = loaded.kind === "ok" ? loaded.inputs : {};
        this.rememberInputs = loaded.kind === "ok" && loaded.remember === true;
        this.dirty = loaded.kind === "ok" && loaded.legacy === true;
      }
      if (this.nextRemember !== undefined && this.document) {
        failure = "errors.save";
        retryable = true;
        const remember = this.nextRemember;
        // Consent is local to this address. Finish the queued write even if the user has left the card.
        await storage.save(
          this.located.address,
          this.sourceRevision,
          savedInputs(this.committed, this.document, remember),
          () => true,
          remember,
        );
        if (!current()) return;
        this.rememberInputs = remember;
        this.nextRemember = undefined;
        if (!fresh()) return;
        if (!this.dirty) {
          this.phase = "ready";
          this.retryAttempts = 0;
          this.givenUp = false;
          return;
        }
        retryable = false;
      }
      failure = "openui.failed";
      const inputs = this.desired;
      const result = await this.services.evaluate(inputs);
      if (!fresh()) return;
      if (!result.ok) {
        const notice = notices[result.code];
        if (typeof notice === "string") failure = notice;
        else if (result.code.startsWith("unsupported_")) failure = "errors.unsupported";
        retryable = result.code === "rpc_network" || result.code === "rpc_error";
        if (this.restored && Object.keys(inputs).length > 0 && inputFailures.has(result.code)) {
          const savedInputsRejected = result.code === "unknown_binding" || (await this.services.evaluate({})).ok;
          if (!fresh()) return;
          if (savedInputsRejected) {
            restore = true;
            failure = "errors.savedInputs";
          }
        }
        throw new Error(
          [result.code, result.at && JSON.stringify(result.at), result.detail].filter(Boolean).join(": "),
        );
      }
      if (this.dirty) {
        failure = "errors.save";
        retryable = true;
        await storage.save(
          this.located.address,
          this.sourceRevision,
          savedInputs(inputs, result.document, this.rememberInputs),
          fresh,
          this.rememberInputs,
        );
        if (!fresh()) return;
      }
      this.cancelRetry();
      this.retryAttempts = 0;
      this.givenUp = false;
      this.dirty = this.restored = this.restoreOffered = false;
      this.committed = inputs;
      this.document = result.document;
      this.phase = "ready";
      this.notice = undefined;
      this.retryable = false;
    } catch (error) {
      if (!fresh()) return;
      this.phase = "failed";
      if (this.document && this.dirty && failure !== "errors.save" && !restore) {
        this.diagnostic = [failure, detail(error)].join(": ");
        failure = "errors.editRejected";
      } else {
        this.diagnostic = detail(error);
      }
      this.notice = failure;
      this.retryable = retryable;
      this.restoreOffered = restore;
      if (retryable) this.scheduleRetry();
      else {
        this.cancelRetry();
        this.retryAttempts = 0;
        this.givenUp = false;
        this.desired = { ...this.committed };
        this.dirty = false;
      }
    } finally {
      this.busy = false;
      if (current()) {
        if (this.revision !== revision) await this.update();
        else changed();
      }
    }
  }

  setRemember(remember: boolean, document: CardDocument | undefined) {
    if (
      !this.services.current() ||
      this.busy ||
      !document ||
      document !== this.document ||
      remember === this.rememberInputs
    )
      return;
    this.nextRemember = remember;
    this.revision++;
    void this.update();
  }

  edit(binding: string, value: InputValue, document: CardDocument | undefined) {
    if (!this.services.current() || !document || document !== this.document || !isBindingName(binding)) return;
    this.desired = { ...this.desired, [binding]: value };
    this.revision++;
    this.dirty = true;
    if (this.busy) this.services.changed();
    else void this.update();
  }

  restoreDefaults() {
    if (!this.services.current() || !this.restoreOffered || this.busy) return;
    this.loaded = this.dirty = true;
    this.restoreOffered = this.restored = false;
    this.rememberInputs = false;
    this.revision++;
    this.desired = {};
    void this.update();
  }

  retryNow(): Promise<void> {
    if (!this.services.current() || this.busy) return Promise.resolve();
    this.cancelRetry();
    this.retryAttempts = 0;
    this.givenUp = false;
    return this.update();
  }
}
