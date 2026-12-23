import { OPENUI_PROFILE, OPENUI_PROTOCOL_VERSION, type EvaluateResponse } from "../shared/display";
import type { OpenUIInputs } from "../shared/inputs";
import { PROTOCOL_LIMITS } from "../shared/limits";
import { parseDeclarations, ProgramError } from "./syntax";

export async function evaluateOpenUI(source: string, inputs: OpenUIInputs): Promise<EvaluateResponse> {
  const version = { v: OPENUI_PROTOCOL_VERSION, profile: OPENUI_PROFILE } as const;
  try {
    const { statements, normalizedSource, argumentRefs } = parseDeclarations(source);
    const [{ validateProgram }, { createRendererRuntime }, { desktopChatLibrary, toRuntimeSource }, { project }] =
      await Promise.all([
        import("./validate"),
        import("@openuidev/lang-core/runtime"),
        import("./support"),
        import("./project"),
      ]);
    const { state, defaults, rememberable } = validateProgram(statements, inputs);
    const runtimeSource = toRuntimeSource(normalizedSource, argumentRefs);
    const snapshot = { ...defaults, ...state };
    let errors: string[] = [];
    const runtime = createRendererRuntime({
      library: desktopChatLibrary,
      initialState: () => snapshot,
      callbacks: () => ({
        onError: (items) => {
          errors = items.map((item) => item.message);
        },
      }),
    });
    try {
      // The client runtime normally draws an empty-store frame before applying defaults. All
      // evaluations on the server must see the checked snapshot, never a transient input domain.
      const initial = runtime.render(null, false).view;
      initial.store.initialize(defaults, state);
      // Desktop stores plain JSON, not the React form adapter's {value, componentType} wrappers.
      initial.evaluationContext.getState = (name) => initial.store.get(name);
      runtime.render(runtimeSource, false);
      runtime.mount();
      runtime.commit();
      const { tree, view } = runtime.render(runtimeSource, false);
      runtime.commit();
      const parsed = runtime.getParseResult();
      const parseError = parsed?.meta.errors[0];
      if (
        !parsed ||
        parsed.meta.errors.length ||
        parsed.meta.incomplete ||
        parsed.meta.unresolved.length ||
        parsed.meta.statementCount !== statements.length ||
        parsed.queryStatements.length ||
        parsed.mutationStatements.length
      )
        throw new ProgramError("invalid_program", parseError?.message ?? "Incomplete or unresolved program", {
          statement: parseError?.statementId?.slice(0, 256) ?? "root",
          ...(parseError?.path && { prop: parseError.path.slice(0, 256) }),
        });
      if (errors.length || !tree.root || tree.root.typeName !== "Card")
        throw new ProgramError("evaluation_failed", errors[0] ?? "Expected an evaluated Card");
      const response = {
        ...version,
        ok: true,
        document: project(tree.root, view.store, statements, inputs, rememberable),
      } as const;
      if (Buffer.byteLength(JSON.stringify(response)) > PROTOCOL_LIMITS.responseBytes)
        throw new ProgramError("limit", "Response exceeds the document size limit");
      return response;
    } finally {
      runtime.unmount();
    }
  } catch (error) {
    if (!(error instanceof ProgramError))
      return { ...version, ok: false, code: "evaluation_failed", detail: "OpenUI evaluation failed" };
    return {
      ...version,
      ok: false,
      code: error.code,
      ...(error.at && { at: error.at }),
      detail: error.message.slice(0, PROTOCOL_LIMITS.diagnosticChars),
    };
  }
}
