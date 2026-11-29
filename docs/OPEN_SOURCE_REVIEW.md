# Related open-source work

Primary repositories reviewed 30 November 2026. Their server implementations were not copied into MotoGuard.

| Reference | Useful pattern | Scope difference |
| --- | --- | --- |
| https://github.com/eclipse-ditto/ditto | Twin state, connectivity, access policies | MotoGuard has a focused motor state and revision checks; not a full twin infrastructure |
| https://github.com/openremote/core | Assets, telemetry, rules, dashboards | Field connectivity is assigned to the IoT workstream |
| https://github.com/Grashjs/cmms | Work orders, assignments and history | MotoGuard has task workflow, not inventory/procurement/enterprise CMMS |
| https://github.com/waico/SKAB | Labelled anomaly benchmark | Trained whole-recording evaluation with explicit profile restrictions |

MotoGuard's distinction is the combined workflow: reliable-data gate, explained alert, inspection task, saved forecast and recovery comparison. Mature platforms exceed this prototype in connectivity, administration, integrations and operational experience. No unsupported superiority claim is made.

See THIRD_PARTY_NOTICES.md for dataset attribution. Referencing architectural patterns does not imply permission to copy implementations under arbitrary terms.
