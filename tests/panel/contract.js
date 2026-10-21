// Validators for contracts/openapi.yaml schemas (OpenAPI 3.1 = JSON Schema 2020-12).
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
const openapi = parse(readFileSync(resolve(contracts, "openapi.yaml"), "utf8"));
const errorSchema = JSON.parse(readFileSync(resolve(contracts, "schemas/error.schema.json"), "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(openapi, "openapi");

export const validateEventInput = ajv.getSchema("openapi#/components/schemas/EventInput");

// KNOWN CONTRACT BUG: Event is allOf[EventInput, {id, status, ...}], but EventInput
// has additionalProperties: false, so the combined schema rejects every event.
// Until contracts/ is fixed (an API/INFRA task), check each half as intended.
export const validateEventSchemaAsWritten = ajv.getSchema("openapi#/components/schemas/Event");
const validateEventServerFields = ajv.getSchema("openapi#/components/schemas/Event/allOf/1");
const SERVER_FIELDS = ["id", "status", "max_transfers", "mint_txid"];

export function validateEvent(event) {
  if (event === null || typeof event !== "object") return false;
  const input = { ...event };
  const server = {};
  for (const key of SERVER_FIELDS) {
    if (key in input) server[key] = input[key];
    delete input[key];
  }
  const ok = validateEventInput(input) && validateEventServerFields(server);
  validateEvent.errors = validateEventInput.errors ?? validateEventServerFields.errors;
  return ok;
}
export const validateProblem = ajv.compile(errorSchema);

export function assertValid(validate, value) {
  if (!validate(value)) {
    throw new Error(`contract violation: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value)}`);
  }
}
