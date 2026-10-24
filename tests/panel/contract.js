// Validators for contracts/openapi.yaml schemas (OpenAPI 3.1 = JSON Schema 2020-12).
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
export const openapi = parse(readFileSync(resolve(contracts, "openapi.yaml"), "utf8"));
const errorSchema = JSON.parse(readFileSync(resolve(contracts, "schemas/error.schema.json"), "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(openapi, "openapi");

export const validateEventInput = ajv.getSchema("openapi#/components/schemas/EventInput");

export const validateEvent = ajv.getSchema("openapi#/components/schemas/Event");
export const validateMintJob = ajv.getSchema("openapi#/components/schemas/MintJob");
export const validateTicket = ajv.getSchema("openapi#/components/schemas/Ticket");
export const validateProblem = ajv.compile(errorSchema);

export function assertValid(validate, value) {
  if (!validate(value)) {
    throw new Error(`contract violation: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value)}`);
  }
}
