# Third-party data and references

- **Electric Motor Temperature / Paderborn PMSM** — Wilhelm Kirchgässner and contributors, https://www.kaggle.com/datasets/wkirgsn/electric-motor-temperature . See PMSM_DATA_LICENSE.md for the original attribution and CC BY-SA 4.0 terms. Derived trained artifacts and replay excerpts preserve that attribution; this project does not assert an overriding license for source data.
- **Skoltech Anomaly Benchmark (SKAB)** — https://github.com/waico/SKAB , pinned commit b2c0d46c2971dcbfe71e26087b6d231998bb91c2. Repository distributed under GPL-3.0. The complete license is included in LICENSE_SKAB.txt. Raw CSVs are separately downloaded. Evaluation excerpts and model artifacts identify this source; training/export source is supplied.
- **F.A.I.R. open dataset of brushed DC motor faults for testing of AI algorithms** — Anibal Reñones / CARTIF (2020), https://doi.org/10.5281/zenodo.4314249 , CC BY 4.0. data/dc_temperature_trace.json extracts temperature/current/timestamps from the published processing spreadsheet. Sensor corruption examples are our modifications, not published physical fault labels.
- **Teammate notebook** — supplied by the team; retained unchanged as research, not asserted to be a validated classifier.
- Eclipse Ditto, OpenRemote and Atlas CMMS were architectural research references. Their server code is not incorporated.

The new platform source is supplied to the team for its project. This delivery does not automatically relicense third-party datasets, excerpts, or pre-existing team material. Retain the above notices when redistributing research artifacts.

## Assistant dependencies and reference notes

The assistant uses LangChain.js (`@langchain/core`, `@langchain/groq`, `@langchain/textsplitters`), the Groq SDK and esbuild. Pinned dependency versions and package licenses are available through `package-lock.json` and the installed packages. The generated Worker preserves dependency legal notices. Groq is an external model service with separate account terms.

`knowledge/industrial.json` contains original short paraphrases with publisher and source links from DOE, Microchip, Diodes, Fluke, ABB, NIST and OSHA. No manufacturer manual is bundled in full. These publishers do not endorse MotoGuard. Preserve article attribution when sharing the corpus.
