import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createTriageServer } from "../server.mjs";

const server = createTriageServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

function post(body) {
  return fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function postJson(value) {
  return post(JSON.stringify(value));
}

test("корректная заявка возвращает готовый черновик", async () => {
  const response = await postJson({ text: "Нужна срочная доставка завтра" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение. Уточним детали заявки.",
  });
});

test("темы pricing и other распознаются", async (t) => {
  await t.test("pricing", async () => {
    const response = await postJson({ text: "Какая стоимость заказа?" });
    const body = await response.json();
    assert.equal(body.status, "ready");
    assert.equal(body.topic, "pricing");
  });

  await t.test("other", async () => {
    const response = await postJson({ text: "Здравствуйте, есть вопрос" });
    const body = await response.json();
    assert.equal(body.status, "ready");
    assert.equal(body.topic, "other");
  });
});

test("сбои модели уходят в ручной разбор без потери HTTP 200", async (t) => {
  const markers = ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"];

  for (const marker of markers) {
    await t.test(marker, async () => {
      const startedAt = performance.now();
      const response = await postJson({ text: `Проверка сценария ${marker}` });
      const elapsedMs = performance.now() - startedAt;

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        status: "manual_review",
        topic: null,
        draft: null,
      });

      if (marker === "[timeout]") {
        // Модель-имитатор отвечает через 1 200 мс, API обязан отвалиться по 300 мс.
        assert.ok(elapsedMs < 1000, `таймаут занял ${elapsedMs.toFixed(0)} мс`);
      }
    });
  }
});

test("пустой, отсутствующий и нестроковый text отклоняется с 400", async (t) => {
  const payloads = [
    ["пустая строка", { text: "" }],
    ["только пробелы", { text: "  \n\t " }],
    ["поле отсутствует", {}],
    ["null", { text: null }],
    ["число", { text: 42 }],
    ["массив", { text: ["доставка"] }],
    ["объект", { text: { value: "доставка" } }],
    ["не объект", null],
    ["массив верхнего уровня", []],
  ];

  for (const [name, payload] of payloads) {
    await t.test(name, async () => {
      const response = await postJson(payload);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { status: "invalid_input" });
    });
  }

  await t.test("битый JSON", async () => {
    const response = await post("{ text: ");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });

  await t.test("пустое тело", async () => {
    const response = await post("");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });
});
