import { DISPLAY_LIMITS, OPENUI_PROFILE, type EvaluateResponse, type OpenUIInputs } from "../shared/display";
import { parseDeclarations, ProgramError } from "./syntax";

export async function evaluateOpenUI(source: string, inputs: OpenUIInputs): Promise<EvaluateResponse> {
  const version = { v: 1, profile: OPENUI_PROFILE } as const;
  try {
    const { statements, runtimeSource } = parseDeclarations(source);
    const [{ validateProgram }, { createRendererRuntime }, { openuiChatLibrary }, { project }] = await Promise.all([
      import("./validate"),
      import("@openuidev/lang-core/runtime"),
      import("./support"),
      import("./project"),
    ]);
    const state = validateProgram(statements, inputs);
    let errors: string[] = [];
    const runtime = createRendererRuntime({
      library: openuiChatLibrary,
      initialState: () => state,
      callbacks: () => ({
        onError: (items) => {
          errors = items.map((item) => item.message);
        },
      }),
    });
    try {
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
      const response = { ...version, ok: true, document: project(tree.root, view.store, statements) } as const;
      if (Buffer.byteLength(JSON.stringify(response)) > DISPLAY_LIMITS.responseChars)
        throw new ProgramError("limit", "Response exceeds 64 KiB");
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
      detail: error.message.slice(0, DISPLAY_LIMITS.diagnosticChars),
    };
  }
}
