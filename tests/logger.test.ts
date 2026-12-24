import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeError } from "../src/lib/logger.js";

test("os erros vão para o log sem os dados do cliente", () => {
  const error = Object.assign(new Error("falhou para 5581988887777 e maria@example.com"), {
    status: 500,
    config: { data: { summary: "assunto privado" } },
  });
  const logged = JSON.stringify(serializeError(error));
  assert.doesNotMatch(logged, /5581988887777|maria@|assunto privado/);
  assert.match(logged, /falhou para \[número\] e \[e-mail\]/);
  assert.match(logged, /"status":500/);
});
