# Push MotoGuard to GitHub

The ZIP contains a complete source folder, not an existing Git repository. It includes trained models, training scripts, tests, Docker files, Windows launchers and documentation. The running workspace database, passwords, private hosting project ID and team email settings are excluded.

## First push

1. Extract the ZIP and open a terminal inside `MotoGuard`, beside `package.json`.
2. Create an **empty** GitHub repository. Do not initialize it with a README, license or .gitignore. Choose your preferred visibility.
3. Replace the placeholders below with your repository details:

```sh
git init -b main
git add .
git commit -m "MotoGuard platform with LangChain Groq assistant"
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPOSITORY.git
git push -u origin main
```

Authenticate through Git's normal credential prompt. Do not put access tokens in source or the remote URL. If Git asks for author identity, configure your own `user.name` and `user.email`.

For a nonempty repository, clone it and add the project on a new branch instead of overwriting history. No force push is required.

## Run and verify

Requires Node.js 24+. Install the pinned dependencies before starting. Configure Groq as described in `docs/ASSISTANT.md` to enable generated answers.

```sh
npm ci
npm test
npm start
```

Open http://127.0.0.1:3000 and create your administrator. For an ephemeral demo use `npm run demo`. Windows launchers: `start.bat` and `start-demo.bat`.

Optional Worker build:

```sh
npm run build
npm run validate
```

The build uses empty deployment settings until you supply your own ignored configuration. Building does not register or deploy a site. GitHub stores source; **GitHub Pages alone cannot run the API and database**. Use Node/Docker hosting or a separately configured and authenticated Worker/D1 deployment.

## Collaboration

Give collaborators access through GitHub repository settings. Use feature branches and pull requests for AI, UI and IoT work. Run `npm test` before merging.

Preserve the data provenance, attribution and license notices under `docs/`. Keep runtime records, secrets, private hosting configuration and raw bulk datasets out of Git; `.gitignore` covers them. The included artifacts fit ordinary Git files. Raw datasets have download and hash-verification instructions.

See `docs/TRAINING.md`, `docs/VALIDATION.md` and `docs/HARDWARE_HANDOFF.md` for evaluation and physical commissioning details.

## Conversational assistant update

The assistant now supports concise technician-style replies, general questions, grounded platform answers, natural follow-ups and saved motor context. Configure Groq to enable generated conversation. The connection is not bundled in this ZIP. Use `docs/ASSISTANT_ACCEPTANCE.md` to review live answer quality after setup; offline tests do not establish model accuracy.
