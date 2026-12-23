import { parseExpression, split, tokenize, type ASTNode } from "@openuidev/lang-core";

import type { EvaluateFailure } from "../shared/display";
import { EVALUATION_LIMITS, PROTOCOL_LIMITS } from "../shared/limits";

export class ProgramError extends Error {
  code: string;
  at?: EvaluateFailure["at"];
  constructor(code: string, detail: string, at?: EvaluateFailure["at"]) {
    super(detail);
    this.code = code;
    this.at = at;
  }
}

export type Declaration = { id: string; line: number; node: ASTNode };
export type ArgumentReference = { call: string; index: number; offset: number };

const identifier = /^\$?[A-Za-z_][A-Za-z0-9_]*$/;
const operators = new Set(["+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "&&", "||"]);
export const builtins = new Set("Count First Last Sum Avg Min Max Sort Filter Round Abs Floor Ceil Each".split(" "));
const prefixedCalls = new Set([...builtins, "OpenUrl", "ToAssistant"]);

export function parseDeclarations(source: string) {
  if (source.length > PROTOCOL_LIMITS.sourceChars) throw new ProgramError("limit", "Source length limit");
  const lexer =
    /[ \t\r]+|\n|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[@$]?[A-Za-z_][A-Za-z_0-9]*|==|!=|>=|<=|&&|\|\||[.=(),\[\]{}?:+*/%<>!-]/gy;
  const tokens: { text: string; start: number; line: number }[] = [];
  let offset = 0,
    line = 1;
  while (offset < source.length) {
    const match = lexer.exec(source);
    if (!match)
      throw new ProgramError(
        source[offset] === "{" || source[offset] === "." ? "unsupported_expression" : "syntax",
        "Unexpected character or invalid quoted string",
        { line },
      );
    const text = match[0];
    if (!/^[ \t\r]/.test(text)) tokens.push({ text, start: offset, line });
    if (tokens.length > EVALUATION_LIMITS.tokens) throw new ProgramError("limit", "Too many tokens", { line });
    if (text === "\n") line++;
    offset = lexer.lastIndex;
  }
  let pos = 0,
    brackets = 0;
  const declarations: { id: string; start: number; end: number; line: number }[] = [];
  const continuedLines = new Set<number>();
  const argumentRefs: ArgumentReference[] = [];
  const skipLines = () => {
    while (tokens[pos]?.text === "\n") {
      if (brackets) continuedLines.add(tokens[pos].start);
      pos++;
    }
  };
  function peek() {
    if (brackets) skipLines();
    return tokens[pos]?.text;
  }
  function fail(message: string): never {
    throw new ProgramError("syntax", message, { line: tokens[pos]?.line ?? line });
  }
  function expect(text: string) {
    if (peek() !== text) fail(`Expected ${text}`);
    pos++;
  }
  function recordArgumentRef(call: string, index: number, start: number) {
    let offset: number | undefined;
    for (let i = start; i < pos; i++) {
      const token = tokens[i];
      if (token.text === "\n" || token.text === "(" || token.text === ")") continue;
      if (
        offset !== undefined ||
        !/^[A-Za-z_][A-Za-z_0-9]*$/.test(token.text) ||
        ["true", "false", "null"].includes(token.text)
      )
        return;
      offset = token.start;
    }
    if (offset !== undefined) argumentRefs.push({ call, index, offset });
  }
  function group(close: string, depth: number, list: boolean, call?: string) {
    brackets++;
    if (!list || peek() !== close) {
      for (let i = 0; ; i++) {
        const start = pos;
        expression(depth + 1);
        if (call) recordArgumentRef(call, i, start);
        if (!list || peek() !== ",") break;
        pos++;
        if (peek() === close) break;
      }
    }
    expect(close);
    brackets--;
  }
  function object(depth: number) {
    brackets++;
    if (peek() !== "}") {
      for (;;) {
        const key = tokens[pos]?.text;
        if (
          !key ||
          ["true", "false", "null"].includes(key) ||
          !/^(?:"(?:[^"\\]|\\.)*"|[A-Za-z_][A-Za-z0-9_]*)$/.test(key)
        )
          fail("Expected object key");
        pos++;
        expect(":");
        expression(depth + 1);
        if (peek() !== ",") break;
        pos++;
        if (peek() === "}") break;
      }
    }
    expect("}");
    brackets--;
  }
  function operand(depth: number) {
    if (depth > EVALUATION_LIMITS.expressionDepth)
      throw new ProgramError("limit", "Expression nesting limit", { line: tokens[pos]?.line ?? line });
    const text = peek();
    if (!text) fail("Missing operand");
    pos++;
    if (text === "!" || text === "-") operand(depth + 1);
    else if (text === "[") group("]", depth, true);
    else if (text === "(") group(")", depth, false);
    else if (text === "{") object(depth);
    else if (/^[A-Za-z_@$]/.test(text)) {
      if (peek() === "(") {
        if (text.startsWith("@") && !prefixedCalls.has(text.slice(1)))
          throw new ProgramError("unsupported_call", text, { line: tokens[pos - 1].line });
        if (!/^(?:@|[A-Z])/.test(text) || prefixedCalls.has(text)) fail("Invalid call prefix");
        pos++;
        group(")", depth, true, text);
      } else if (text.startsWith("@")) fail("Expected function call");
    } else if (!/^[\d"]/.test(text)) fail("Expected expression");
    while (peek() === "." || peek() === "[") {
      if (tokens[pos++].text === "[") group("]", depth, false);
      else {
        const field = peek();
        if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(field ?? "") || ["true", "false", "null"].includes(field))
          fail("Expected member name");
        pos++;
      }
    }
  }
  function expression(depth: number) {
    operand(depth);
    while (operators.has(peek())) {
      pos++;
      operand(depth);
    }
    if (peek() === "?") {
      pos++;
      expression(depth + 1);
      expect(":");
      expression(depth + 1);
    }
  }
  skipLines();
  while (pos < tokens.length) {
    const { text: id, start, line } = tokens[pos];
    if (!identifier.test(id)) fail("Expected declaration name");
    pos++;
    expect("=");
    expression(1);
    declarations.push({ id, start, end: tokens[pos]?.start ?? source.length, line });
    if (pos < tokens.length && peek() !== "\n") fail("Unexpected trailing token");
    skipLines();
  }
  // Chat tokenizes a line-leading -2 as a negative literal even after a left operand.
  const normalizedSource = source.replace(/\n/g, (newline, offset) => (continuedLines.has(offset) ? " " : newline));
  const raw = split(tokenize(normalizedSource));
  if (raw.length !== declarations.length) fail("Declaration boundary mismatch");
  const statements = declarations.map(({ id, start, end, line }, i) => {
    if (raw[i].id !== id || raw[i].start !== start || raw[i].end !== end) fail("Invalid declaration");
    return { id, line, node: parseExpression(raw[i].tokens) };
  });
  return { statements, normalizedSource, argumentRefs };
}
