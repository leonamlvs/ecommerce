import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const contracts = new URL("../contracts/", import.meta.url);
const vendor = new URL("vendor/fraud-engine/assessments/v1/", contracts);
const receiverPath = new URL(
  "openapi/v1/risk-callback.openapi.json",
  contracts,
);
const load = (url) => JSON.parse(readFileSync(url, "utf8"));
const snapshot = (name) => load(new URL(name, vendor));
const localFixture = (name) =>
  load(new URL("fixtures/v1/" + name + ".json", contracts));

const expectedFiles = [
  "assessments.openapi.json",
  "assessments.schema.json",
  "fixtures/callback-approve.json",
  "fixtures/callback-cancelled.json",
  "fixtures/callback-error.json",
  "fixtures/callback-incompatible.json",
  "fixtures/callback-review.json",
];
const receiver = load(receiverPath);
const operation = receiver.paths["/v1/webhooks/risk"].post;
const producer = snapshot("assessments.openapi.json");
const schema = snapshot("assessments.schema.json");
const ajv = new Ajv2020({ strict: true });
addFormats(ajv, ["date-time"]);
ajv.addSchema(schema);
const expectedReceiverRef =
  "../../vendor/fraud-engine/assessments/v1/assessments.schema.json#/$defs/RiskCallback";

test("provider snapshot is complete and matches its pinned version and file checksums", () => {
  const source = snapshot("source.json");
  assert.equal(source.repository, "leonamlvs/fraud-engine");
  assert.match(source.commit, /^[a-f0-9]{40}$/);
  assert.equal(source.version, "1.0.0");
  assert.equal(producer.info.version, source.version);
  assert.deepEqual(Object.keys(source.sha256).sort(), expectedFiles);
  for (const name of expectedFiles) {
    const hash = createHash("sha256")
      .update(readFileSync(new URL(name, vendor)))
      .digest("hex");
    assert.equal(hash, source.sha256[name], name);
  }
});

test("both OpenAPI documents validate offline and the receiver uses the pinned body", async () => {
  const options = { resolve: { http: false } };
  await SwaggerParser.validate(fileURLToPath(receiverPath), options);
  await SwaggerParser.validate(
    fileURLToPath(new URL("assessments.openapi.json", vendor)),
    options,
  );
  assert.equal(
    producer.components.schemas.RiskCallback.$ref,
    "./assessments.schema.json#/$defs/RiskCallback",
  );
  assert.equal(operation.requestBody.required, true);
  assert.equal(
    operation.requestBody.content["application/json"].schema.$ref,
    expectedReceiverRef,
  );
});

test("the receiver accepts compatible callbacks and rejects breaking fixtures", () => {
  const pointer = new URL(
    operation.requestBody.content["application/json"].schema.$ref,
    receiverPath,
  ).hash;
  const validate = ajv.compile({ $ref: schema.$id + pointer });
  for (const fixture of [
    "callback-review",
    "callback-approve",
    "callback-cancelled",
    "callback-error",
  ]) {
    assert.equal(
      validate(snapshot("fixtures/" + fixture + ".json")),
      true,
      fixture,
    );
  }
  assert.equal(
    validate(snapshot("fixtures/callback-incompatible.json")),
    false,
  );
  const approved = snapshot("fixtures/callback-approve.json");
  assert.equal(validate({ ...approved, schemaVersion: 2 }), false);
  assert.equal(
    validate({ ...approved, occurredAt: "2026-02-31T20:00:00Z" }),
    false,
  );
  delete approved.requestId;
  assert.equal(validate(approved), false);
});

test("receiver acknowledgment, required signature metadata and conflict match fixtures", () => {
  const receipt = localFixture("callback-receipt");
  assert.deepEqual(operation.security, [{ riskCallbackSignature: [] }]);
  const signature = receiver.components.securitySchemes.riskCallbackSignature;
  assert.equal(signature.type, "apiKey");
  assert.equal(signature.in, "header");
  assert.equal(signature.name, "X-Webhook-Signature");
  assert.match(receipt.headers[signature.name], /^[a-f0-9]{64}$/);
  assert.deepEqual(operation.parameters.map((header) => header.name).sort(), [
    "X-Webhook-Key-Id",
    "X-Webhook-Timestamp",
  ]);
  for (const header of operation.parameters) {
    assert.equal(header.in, "header");
    assert.equal(header.required, true);
    assert.equal(
      ajv.validate(header.schema, receipt.headers[header.name]),
      true,
    );
  }
  assert.equal(receipt.responseStatus, 204);
  assert.ok(operation.responses[receipt.responseStatus]);
  assert.equal(operation.responses[receipt.responseStatus].content, undefined);
  assert.equal(
    ajv.validate(
      operation.responses["409"].content["application/json"].schema,
      localFixture("callback-conflict"),
    ),
    true,
  );
});
