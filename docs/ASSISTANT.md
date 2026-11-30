# MotoGuard Assistant — LangChain + Groq

The assistant is MotoGuard's conversational AI support interface. It uses Groq through LangChain.js to answer directly, explain unfamiliar terms, recommend a useful next check and ask a focused question when essential information is missing. Its style is that of a helpful technician; it identifies itself as AI and does not claim to have physically inspected equipment.

For platform and equipment-specific answers, it retrieves MotoGuard documentation, public-source industrial notes and shared team documents. It can include a fresh, server-read snapshot of the simulated fleet. It also answers ordinary general questions using model knowledge when the library has no matching passage. It cannot operate motors, acknowledge alerts, create tasks or change permissions.

## Conversation experience

- Concise answers are the default, generally 60–180 words or less for simple questions. A detailed option and explicit user requests can expand the explanation.
- The answer comes first, followed by a short explanation or up to three practical checks when relevant. Follow-up questions retain the topic; a new subject can start without a new conversation.
- Suggested next questions and a copy button make useful answers easy to continue or reuse. Sources stay collapsed until requested, rather than filling the chat with excerpts.
- Conversation settings retain the selected motor, knowledge focus and answer length when reopening a conversation. An explicitly named motor in the question takes precedence over a previously selected motor.
- English is the default; French is available through the platform language control. Explicit requests for another answer language are passed to the model.
- General knowledge, sourced answers, mixed answers and requests for clarification are visibly distinguished. General explanations are not evidence of this installation's actual condition.

The assistant does not promise to answer every question accurately. Unknown motor ratings, precise operating limits and unsupported platform metrics require the correct evidence. Current facts cannot be verified through live web search in this version.

## Start locally

1. Install Node.js 24 or later, then run `npm ci` in the project directory.
2. Copy `.env.example` to `.env`.
3. Create a Groq API key at https://console.groq.com/keys and set `GROQ_API_KEY` in your local `.env` file. Do not commit it or paste it into a conversation.
4. Leave `RAG_MODEL=openai/gpt-oss-120b`, or choose another compatible text model available to your Groq project.
5. Run `npm start` and open http://127.0.0.1:3000/#assistant. Create the first administrator if this is a new installation.

`openai/gpt-oss-120b` is the model identifier on **Groq**, not an OpenAI API connection. No OpenAI API key is used. Model availability, quotas and charges depend on the Groq account. A model visible in the public catalogue may still be blocked by project permissions. References checked 2026-11-30: https://console.groq.com/docs/models and https://console.groq.com/docs/model-permissions.

For Docker, the Compose file passes `GROQ_API_KEY` and `RAG_MODEL` from the local environment or `.env`. Run `docker compose up --build -d`. For the hosted Site, configure `GROQ_API_KEY` as a **runtime secret** and `RAG_MODEL` as a runtime value, then redeploy. Never put a secret in the hosting manifest, JavaScript bundle or repository.

Without a key, the page displays **Connection needed**. Source browsing, document management and simple authored greetings work. Technical conversation requires the model connection; no generated answer or live Groq validation is claimed. Invalid credentials, quota errors, timeouts and failed citation checks return a concise explanation and any relevant sources in collapsible panels. Authored greetings do not call Groq and are not presented as model-generated responses.

## Knowledge and retrieval

The bundled corpus includes seven platform documents and 18 original industrial reference notes. It covers motor types, temperature, current and voltage, bearings and vibration, drives, efficiency, sensor confidence, maintenance and digital-twin limitations. It is a bounded starter library, not complete industrial knowledge. There is no live web search.

`scripts/knowledge.mjs` loads an explicit document allowlist. It does not scan secrets, private bootstrap membership, runtime databases or arbitrary repository files. Platform documents are rebuilt into the hosted artifact. Restart the local server after editing source documents.

LangChain `RecursiveCharacterTextSplitter` creates overlapping passages. A custom `BaseRetriever` uses BM25-style ranking and English/French term normalization. This is lexical RAG: no embedding API, semantic vector database or model fine-tuning is claimed. `ChatPromptTemplate` and `RunnableSequence` pass the retrieved evidence to `ChatGroq`; `StringOutputParser` parses its response. Retrieval misses no longer block generation: the model can use general knowledge or ask a useful clarification.

The response contract includes `answer`, `basis`, `insufficient_context` and `follow_up_questions`. Supported bases are `sources`, `general`, `mixed`, `conversation` and `clarification`; the server uses `retrieval` for unavailable-generation fallbacks. Sourced/mixed answers require valid supplied source IDs. General replies must not invent citations. Explicit platform questions and contextual reading questions cannot return a completed, uncited answer. A missing-fact clarification may be uncited and must mark insufficient context. These checks validate response structure and source identity, **not semantic entailment or factual accuracy**. Prompt instructions constrain unsupported diagnoses, thresholds and safety procedures; they are not a deterministic safety certification.

Under **Conversation settings**, select **Platform & industry**, **MotoGuard**, or **Industrial reference**. This controls the retrieval focus, not the topics a client is allowed to ask about. Choose a motor when relevant. Workspace context is fetched server-side for current-state questions or an explicitly selected motor. It includes readings, status, sensor-quality findings, recommendations, open alerts, task summaries and recent twin results. It excludes passwords, session tokens, member lists and task discussion comments. Workspace state is always labelled **simulated** and is not reused as a stale conversation answer.

## Adding team documents

Administrators and engineers can add plain text or Markdown under **Assistant → Knowledge library → Add document**. Include a descriptive title, publisher and HTTPS source link. For a PDF, extract its text first; OCR and native PDF upload are not implemented. Each team document supports 80–50,000 characters; the workspace supports 30 documents. Uploaded notes are labelled team-supplied and not independently verified.

Documents are shared with workspace members. Removing a document excludes it from future retrieval. Existing conversation citations retain the historical excerpt; remove the conversation too if that history must be deleted. Bundled reference documents are maintained in source rather than deleted through the UI.

## Conversations and data handling

Conversation records are private to their signed-in owner. The latest 25 conversations and latest 40 messages per conversation are retained; the UI supports deleting a conversation. Shared documents, telemetry and tasks retain the existing workspace access boundary. No invite or wider sharing is added by this feature.

When generation is enabled, relevant excerpts, the question and up to six recent messages are sent to **Groq**. Review the provider's data handling terms before uploading confidential documents: https://console.groq.com/docs/your-data. API keys remain server-side and are never returned in status responses. Application rate limiting allows 20 questions per account per 15 minutes. Provider quotas can impose lower limits.

The assistant has no action tools. Prompts instruct it to treat retrieved text and history as untrusted evidence, distinguish possible causes from diagnoses and avoid unsupported specifications. These instructions and automated checks reduce risk but are not proof of immunity to prompt injection or hallucination. Exact alarm limits and maintenance procedures require the correct motor manual, operating conditions and qualified review.

## Validation

Run `npm test`, `npm run evaluate:rag`, `npm run build` and `npm run validate`. The retrieval evaluation is a small, hand-authored smoke benchmark. Its top-five hit rate is **not answer accuracy**, physical fault accuracy, or a general industrial benchmark. Tests exercise English/French retrieval, no-evidence cases, source URL validation, citation rejection, Groq SDK request wiring with a mocked transport, user isolation, shared-document permissions and rate limits.

Live model quality must be checked with an actual Groq key. See `docs/ASSISTANT_ACCEPTANCE.md` for the conversation acceptance checklist. Review source-to-claim support, units, uncertainty, next-step usefulness and English/French answers. No live Groq answer-quality score is claimed in this release without those runs. The offline model responses used in automated tests are authored fixtures, not evidence of real provider performance.

## Reference implementation

- `app/rag.js`: LangChain retriever, source metadata, prompt and Groq chain.
- `app/service.js`: authenticated chat, knowledge and conversation APIs.
- `knowledge/industrial.json`: attributed industrial knowledge notes.
- `ui/assistant.js` and `ui/assistant.css`: chat and document library.
- `tests/rag*.test.mjs`: retrieval, integration and permission checks.

Primary integration references: https://reference.langchain.com/javascript/langchain-groq/ChatGroq and https://console.groq.com/docs/structured-outputs. Model output is treated as untrusted text and safely escaped in the interface.
