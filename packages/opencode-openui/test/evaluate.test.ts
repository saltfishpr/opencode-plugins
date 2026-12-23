import { expect, it } from "vitest";

import { isEvaluateResponse } from "../shared/display-guard";
import { evaluateOpenUI } from "../src/evaluate";
import { OpenUI } from "../src/rpc";
import { planCard } from "./plan-card";

const protocol = OpenUI.methods.evaluate;

it("preserves an obsolete selection and marks the field for review on Desktop", async () => {
  const request = { v: 2, profile: "chat-1", source: planCard(), inputs: { $plan: "retired" } };
  const { source, inputs } = protocol.input.parse(request);
  const response = await evaluateOpenUI(source, inputs);

  expect(response).toMatchObject({
    v: 2,
    profile: "chat-1",
    ok: true,
    document: {
      rememberable: ["$plan"],
      root: {
        children: [{ kind: "form", fields: [{ issue: "domain", control: { kind: "select", value: "retired" } }] }],
      },
    },
  });
  expect(protocol.output.safeParse(response).success).toBe(true);
  expect(isEvaluateResponse(JSON.parse(JSON.stringify(response)))).toBe(true);
});

it("does not remember a Select binding shared with a text input by default", async () => {
  const source = planCard('FormControl("Alias", Input("alias", null, "text", null, $plan))');
  const result = await evaluateOpenUI(source, {});
  expect(result).toMatchObject({ ok: true, document: { rememberable: [] } });
  expect(isEvaluateResponse(result)).toBe(true);
});

it("rejects a password value binding with a Desktop-readable diagnostic", async () => {
  const source = planCard('FormControl("Secret", Input("secret", null, "password", null, $plan))');
  const result = await evaluateOpenUI(source, {});
  expect(result).toMatchObject({ v: 2, profile: "chat-1", ok: false, code: "sensitive_binding" });
  expect(isEvaluateResponse(result)).toBe(true);
});

it("rejects a success envelope whose document root is not a card", () => {
  const version = { v: 2, profile: "chat-1" };
  const response = { ...version, ok: true, document: { ...version, root: { kind: "separator" } } };
  expect(protocol.output.safeParse(response).success).toBe(false);
  expect(isEvaluateResponse(response)).toBe(false);
});

it("rejects incompatible versions and profiles on both sides of the wire", () => {
  for (const version of [
    { v: 1, profile: "chat-1" },
    { v: 2, profile: "other" },
  ]) {
    const request = { ...version, source: planCard(), inputs: {} };
    const response = { ...version, ok: false, code: "invalid_value" };
    expect(protocol.input.safeParse(request).success).toBe(false);
    expect(isEvaluateResponse(response)).toBe(false);
  }
});
