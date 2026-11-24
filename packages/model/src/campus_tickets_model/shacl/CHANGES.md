# SHACL shapes: version history

Rules for a version bump are in `version.ttl`. `validate()` reports the version
it used (`ValidationResult.shapes_version`); stored validation results and API
errors can be traced to it.

| Version | Task | Change |
| --- | --- | --- |
| 1.1.0 | MODEL-05 | Turkish messages (`@tr`) beside the English ones (`@en`), field names (`sh:name`) on every property shape. No rule changed. |
| 1.0.0 | MODEL-03, MODEL-04 | EventShape, ResaleRuleShape, TicketShape, TransferShape, CheckInShape and their SPARQL rules. |
