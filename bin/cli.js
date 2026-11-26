#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import pc from "picocolors";
import { getProjectConfig } from "./lib/prompts.js";
import prompts from "prompts";
import { setupService } from "./lib/service-setup.js";
import { generateReadme } from "./lib/readme-generator.js";
// No TS->JS transform: templates contain language-specific folders (base/js, base/ts)
import {
  generateDockerCompose,
  generatePm2Config,
  generatePnpmWorkspace,
  copyDockerfile,
  copyDockerignore,
} from "./lib/microservice-config.js";
import {
  ensurePackageManager,
  getPackageManagerCommands,
} from "./lib/package-manager.js";
import { resolveDependencyVersions } from "./lib/dependencies.js";

function writeDependabotConfig(target, config, allServices = []) {
  if (config.isInMicroserviceProject || !config.cicd) {
    return;
  }

  const githubDir = path.join(target, ".github");
  fs.mkdirSync(githubDir, { recursive: true });

  let dependabotContent = `version: 2
updates:
  - package-ecosystem: "npm"
    directory: "/"
    schedule:
      interval: "weekly"
    open-pull-requests-limit: 10
    ignore:
      - dependency-name: "typescript"
        update-types: ["version-update:semver-major"]
    groups:
      dev-tooling:
        patterns:
          - "eslint*"
          - "@typescript-eslint/*"
          - "prettier*"
          - "typescript"
`;

  if (config.projectType === "microservice" && Array.isArray(allServices)) {
    for (const service of allServices) {
      dependabotContent += `  - package-ecosystem: "npm"
    directory: "/services/${service}"
    schedule:
      interval: "weekly"
    groups:
      dependencies:
        patterns:
          - "*"
`;
    }
  }

  dependabotContent += `  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "monthly"
`;

  fs.writeFileSync(path.join(githubDir, "dependabot.yml"), dependabotContent);
}

function writeStarterWorkflow(target, config) {
  if (config.isInMicroserviceProject || !config.cicd) {
    return;
  }

  const workflowsDir = path.join(target, ".github", "workflows");
  fs.mkdirSync(workflowsDir, { recursive: true });

  const workflowName = config.sanitizedName
    ? `${config.sanitizedName} CI/CD`
    : "Build CI/CD";

  const deploymentTarget = config.deploymentTarget || "ci-only";
  const releaseTrigger = config.releaseTrigger || "manual";
  const deploymentEnvironments = config.deploymentEnvironments || "single";
  const pm = config.packageManager || "npm";

  let setupPmSteps = "";
  let installCmd = "npm install";
  let checkFormatCmd = "npm run check-format";
  let lintCmd = "npm run lint";
  let buildCmd = "npm run build";

  if (pm === "pnpm") {
    setupPmSteps = `      - name: Setup pnpm\n        uses: pnpm/action-setup@v4\n        with:\n          version: 9\n\n`;
    installCmd = "pnpm install";
    checkFormatCmd = "pnpm run check-format";
    lintCmd = "pnpm run lint";
    buildCmd = "pnpm run build";
  } else if (pm === "yarn") {
    installCmd = "yarn install";
    checkFormatCmd = "yarn run check-format";
    lintCmd = "yarn run lint";
    buildCmd = "yarn run build";
  } else if (pm === "bun") {
    setupPmSteps = `      - name: Setup Bun\n        uses: oven-sh/setup-bun@v2\n\n`;
    installCmd = "bun install";
    checkFormatCmd = "bun run check-format";
    lintCmd = "bun run lint";
    buildCmd = "bun run build";
  }

  const cacheOption =
    pm === "pnpm" || pm === "yarn" || pm === "npm"
      ? `\n          cache: "${pm}"`
      : "";

  const releaseTriggerBlock =
    releaseTrigger === "push-main"
      ? `  push:\n    branches:\n      - main`
      : releaseTrigger === "tag"
      ? `  push:\n    tags:\n      - "v*"`
      : "";

  const deploymentJob =
    deploymentTarget === "ci-only"
      ? ""
      : deploymentTarget === "platform"
      ? `\n  deploy:\n    name: Deploy to managed app platform\n    runs-on: ubuntu-latest\n    needs: build\n    environment: ${
          deploymentEnvironments === "staging-prod" ? "staging" : "production"
        }\n    steps:\n      - name: Placeholder deployment step\n        run: echo "Wire this job to your platform (Render, Railway, Fly, etc.)"\n`
      : deploymentTarget === "docker"
      ? `\n  deploy:\n    name: Deploy to Docker registry\n    runs-on: ubuntu-latest\n    needs: build\n    environment: ${
          deploymentEnvironments === "staging-prod" ? "staging" : "production"
        }\n    steps:\n      - name: Placeholder image publish step\n        run: echo "Wire this job to your registry and image deploy target"\n`
      : deploymentTarget === "kubernetes"
      ? `\n  deploy:\n    name: Deploy to Kubernetes\n    runs-on: ubuntu-latest\n    needs: build\n    environment: ${
          deploymentEnvironments === "staging-prod" ? "staging" : "production"
        }\n    steps:\n      - name: Placeholder kubectl step\n        run: echo "Wire this job to kubectl, Helm, or your cluster CD flow"\n`
      : `\n  deploy:\n    name: Deploy serverless release\n    runs-on: ubuntu-latest\n    needs: build\n    environment: ${
          deploymentEnvironments === "staging-prod" ? "staging" : "production"
        }\n    steps:\n      - name: Placeholder serverless deploy step\n        run: echo "Wire this job to your serverless provider"\n`;

  const onBlock =
    releaseTrigger === "manual"
      ? `  workflow_dispatch:`
      : `${releaseTriggerBlock}\n  pull_request:\n    branches:\n      - main\n      - dev`;

  const isMicroservice = config.projectType === "microservice";
  const isTypeScript = config.language !== "javascript";

  const cacheDepPath =
    pm === "npm"
      ? `\n          cache-dependency-path: "**/package-lock.json"`
      : pm === "pnpm"
      ? `\n          cache-dependency-path: "**/pnpm-lock.yaml"`
      : pm === "yarn"
      ? `\n          cache-dependency-path: "**/yarn.lock"`
      : "";

  const deployNeeds =
    isMicroservice && isTypeScript
      ? "needs: [format-and-lint, build]"
      : isMicroservice
      ? "needs: [format-and-lint]"
      : "needs: build";

  const adjustedDeploymentJob = deploymentJob.replace(
    /needs: build/g,
    deployNeeds
  );

  let workflowContent;

  if (isMicroservice) {
    const buildJob = isTypeScript
      ? `
  # ------------------------
  # 3️⃣ BUILD CHANGED SERVICES
  # ------------------------
  build:
    name: Build (\${{ matrix.service }})
    runs-on: ubuntu-latest
    needs: [changes, format-and-lint]
    if: needs.changes.outputs.has_services == 'true'
    strategy:
      fail-fast: false
      matrix:
        service: \${{ fromJson(needs.changes.outputs.services) }}
    steps:
      - name: Checkout code
        uses: actions/checkout@v6

${setupPmSteps}      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 20.x${cacheOption}${cacheDepPath}

      - name: Install service dependencies
        shell: bash
        run: |
          if [ -f shared/package.json ]; then
            (cd shared && ${installCmd})
          fi
          (cd "services/\${{ matrix.service }}" && ${installCmd})

      - name: Build service
        shell: bash
        run: (cd "services/\${{ matrix.service }}" && ${buildCmd})
`
      : "";

    workflowContent = `name: ${workflowName}

on:
${onBlock}

jobs:
  # ------------------------
  # 1️⃣ DETECT CHANGED SERVICES
  # ------------------------
  changes:
    name: Detect Changes
    runs-on: ubuntu-latest
    outputs:
      services: \${{ steps.filter.outputs.services }}
      has_services: \${{ steps.filter.outputs.has_services }}
    steps:
      - name: Checkout code
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      - name: Find affected services
        id: filter
        shell: bash
        run: |
          node -e '
            const fs = require("fs");
            const { execSync } = require("child_process");

            const allServices = fs.existsSync("services")
              ? fs.readdirSync("services").filter((d) => fs.statSync("services/" + d).isDirectory())
              : [];

            const eventName = process.env.GITHUB_EVENT_NAME || "";
            const baseRef = process.env.GITHUB_BASE_REF || "";
            const beforeSha = process.env.BEFORE_SHA || "";

            let changedFiles = [];
            let runAll = eventName === "workflow_dispatch";

            if (!runAll) {
              try {
                let range = "";
                if (eventName === "pull_request" && baseRef) {
                  range = "origin/" + baseRef + "...HEAD";
                } else if (beforeSha && !/^0+$/.test(beforeSha)) {
                  range = beforeSha + "...HEAD";
                } else {
                  range = "HEAD~1...HEAD";
                }
                const out = execSync("git diff --name-only " + range, { encoding: "utf8" });
                changedFiles = out.split(/\\r?\\n/).filter(Boolean);
              } catch {
                runAll = true;
              }
            }

            if (
              !runAll &&
              changedFiles.some((f) =>
                /^(shared\\/|package(-lock)?\\.json$|pnpm-workspace\\.yaml$|tsconfig\\.json$|eslint\\.config\\.js$|\\.prettierrc|\\.github\\/workflows\\/)/.test(f)
              )
            ) {
              runAll = true;
            }

            const affected = runAll
              ? allServices
              : [...new Set(
                  changedFiles
                    .map((f) => f.match(/^services\\/([^/]+)\\//)?.[1])
                    .filter((s) => s && allServices.includes(s))
                )];

            const outFile = process.env.GITHUB_OUTPUT;
            fs.appendFileSync(outFile, "services=" + JSON.stringify(affected) + "\\n");
            fs.appendFileSync(outFile, "has_services=" + (affected.length > 0 ? "true" : "false") + "\\n");
          '
        env:
          BEFORE_SHA: \${{ github.event.before }}

  # ------------------------
  # 2️⃣ FORMAT & LINT
  # ------------------------
  format-and-lint:
    name: Format & Lint
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v6

${setupPmSteps}      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 20.x${cacheOption}${cacheDepPath}

      - name: Install root dependencies
        run: ${installCmd}

      - name: Check code format
        run: ${checkFormatCmd}

      - name: Run linter
        run: ${lintCmd}
${buildJob}${adjustedDeploymentJob}
`;
  } else {
    const buildStep = isTypeScript
      ? `\n      - name: Run build
        run: ${buildCmd}\n`
      : "\n";

    workflowContent = `name: ${workflowName}

on:
${onBlock}

jobs:
  # ------------------------
  # 1️⃣ BUILD & CHECK JOB
  # ------------------------
  build:
    name: Build & Check
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v6

${setupPmSteps}      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 20.x${cacheOption}

      - name: Install dependencies
        run: ${installCmd}

      - name: Check code format
        run: ${checkFormatCmd}

      - name: Run linter
        run: ${lintCmd}
${buildStep}${adjustedDeploymentJob}
`;
  }

  fs.writeFileSync(path.join(workflowsDir, "ci_cd.yml"), workflowContent);
}

function writePullRequestTemplate(target, config) {
  if (config.isInMicroserviceProject || !config.cicd) {
    return;
  }

  const githubDir = path.join(target, ".github");
  fs.mkdirSync(githubDir, { recursive: true });

  const prTemplateContent = `# Description

<!--- Describe your changes in detail -->

This PR ...

# Changes Proposed

## What were you told to do?

## What did you do?

## Types of changes

<!--- What types of changes does your code introduce? Put an x in all the boxes that apply: -->

- [ ] Bug fix (non-breaking change which fixes an issue)
- [ ] New feature (non-breaking change which adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to change)
- [ ] Chore (changes that do not relate to a fix or feature and don't modify src or test files)

# Check List

<!--- Go over all the following points, and put an x in all the boxes that apply. -->
<!--- If you're unsure about any of these, don't hesitate to ask. We're here to help! -->

- [x] My code follows the code style of this project.
- [x] This PR does not contain plagiarized content.
- [x] The title and description of the PR are clear and explain the approach.
- [x] I am making a pull request against the dev branch (left side).
- [x] My commit message style matches our requested structure.
- [x] My code additions will not fail code linting checks or unit tests.
- [x] I am only making changes to files I was requested to.

---

# Images

<!-- Add Screenshots of: -->

- Linting check (run npm lint)
`;

  fs.writeFileSync(
    path.join(githubDir, "pull_request_template.md"),
    prTemplateContent
  );
}

function writeContributingGuide(target, config) {
  if (config.isInMicroserviceProject || !config.cicd) {
    return;
  }

  const contributingContent = `# Contributing

Thank you for your interest in contributing to **${config.sanitizedName}**! We appreciate your help in making this project better.

## Getting Started

1. **Fork the repository** — Click the fork button on GitHub to create your own copy.
2. **Clone your fork** — Clone your forked repository to your local machine:
   \`\`\`bash
   git clone https://github.com/YOUR_USERNAME/${config.sanitizedName}.git
   cd ${config.sanitizedName}
   \`\`\`
3. **Add upstream remote** — Keep a reference to the original repository:
   \`\`\`bash
   git remote add upstream https://github.com/ORIGINAL_OWNER/${config.sanitizedName}.git
   \`\`\`

## Development Setup

1. **Install dependencies**:
   \`\`\`bash
   npm install
   \`\`\`

2. **Create a feature branch**:
   \`\`\`bash
   git checkout -b feature/your-feature-name
   \`\`\`

3. **Make your changes** and commit with clear, descriptive messages:
   \`\`\`bash
   git add .
   git commit -m "feat: add your feature description"
   \`\`\`

## Code Quality

Before submitting a pull request, ensure your code meets our standards:

### Linting

Run the linter to check for code style issues:
\`\`\`bash
npm run lint
\`\`\`

Fix any issues automatically (when possible):
\`\`\`bash
npm run lint -- --fix
\`\`\`

### Formatting

We use Prettier for code formatting. Format your code before committing:
\`\`\`bash
npm run format
\`\`\`

### Building

Ensure your changes build successfully:
\`\`\`bash
npm run build
\`\`\`

### Testing

Run tests to verify your changes:
\`\`\`bash
npm run test
\`\`\`

## Commit Message Guidelines

Follow these conventions for commit messages:

- \`feat:\` for new features
- \`fix:\` for bug fixes
- \`docs:\` for documentation changes
- \`style:\` for code style changes (formatting, missing semicolons, etc.)
- \`refactor:\` for code refactoring
- \`test:\` for testing changes
- \`chore:\` for dependency updates, build changes, etc.

**Example:**
\`\`\`
feat: add user authentication endpoint
fix: resolve null pointer exception in service
docs: update API documentation
\`\`\`

## Pull Request Process

1. **Sync your branch** with the main repository:
   \`\`\`bash
   git fetch upstream
   git rebase upstream/main
   \`\`\`

2. **Push your changes**:
   \`\`\`bash
   git push origin feature/your-feature-name
   \`\`\`

3. **Create a Pull Request** on GitHub with:
   - A clear, concise title describing your changes
   - A detailed description using our PR template
   - Reference to any related issues (e.g., "Closes #123")

4. **Address feedback** — Respond to code review comments and make requested changes

5. **Merge** — Once approved and all checks pass, your PR will be merged

## Code Style

- Use **consistent indentation** (2 spaces)
- Follow **ESLint** and **Prettier** configurations
- Write **descriptive variable and function names**
- Add **comments** for complex logic
- Keep **functions small** and focused

## Reporting Issues

Found a bug? Please open an issue on GitHub with:
- A clear, descriptive title
- Steps to reproduce the issue
- Expected vs. actual behavior
- Your environment (OS, Node version, etc.)
- Any relevant error messages or logs

## Questions or Need Help?

- Check the [README.md](../README.md) for project overview
- Review existing issues and documentation
- Open a discussion if you have questions

## Code of Conduct

Please be respectful and welcoming to all contributors. We are committed to providing a harassment-free environment.

---

Thank you for contributing! Your efforts help make this project better for everyone. 🙏
`;

  fs.writeFileSync(path.join(target, "CONTRIBUTING.md"), contributingContent);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Get project configuration from user
const config = await getProjectConfig();
const pmResolution = await ensurePackageManager(config.packageManager);
config.packageManager =
  pmResolution.preferredPm || config.packageManager || "npm";
config.installPm = pmResolution.pm || "npm";
config.skipInstall = pmResolution.skipInstall || false;
const pm = getPackageManagerCommands(config.installPm);
const preferredPmCmds = getPackageManagerCommands(config.packageManager);

const {
  sanitizedName,
  target,
  isExistingProject,
  mode,
  isInMicroserviceProject,
} = config;

const baseRoot =
  config.language === "javascript"
    ? path.join(__dirname, "../template/base/js")
    : path.join(__dirname, "../template/base/ts");
const base = baseRoot;

// Determine which services to create
const servicesToCreate = [];
const servicesToSetup = [];
if (isInMicroserviceProject) {
  const newServiceName = config.serviceName.replace(/\s+/g, "-");
  servicesToCreate.push(newServiceName);
} else if (config.projectType === "microservice") {
  servicesToCreate.push("gateway");
  servicesToCreate.push("health-service");
  if (config.auth) {
    servicesToCreate.push("auth-service");
  }
}

// Validate and prepare project
if (!isInMicroserviceProject && config.projectType === "microservice") {
  if (isExistingProject) {
    const dirDisplay = target === process.cwd() ? "." : sanitizedName;
    console.error(
      `\n${pc.red("❌ Error:")} Directory ${pc.bold(
        dirDisplay
      )} already exists and is not empty!`
    );
    process.exit(1);
  }
  console.log(
    `\n${pc.cyan("🏗️  Creating microservices:")} ${pc.bold(
      servicesToCreate.join(", ")
    )}...\n`
  );
} else if (!isInMicroserviceProject && config.projectType === "monolith") {
  if (isExistingProject) {
    const dirDisplay = target === process.cwd() ? "." : sanitizedName;
    console.error(
      `\n${pc.red("❌ Error:")} Directory ${pc.bold(
        dirDisplay
      )} already exists and is not empty!`
    );
    process.exit(1);
  }
  fs.cpSync(base, target, { recursive: true });

  // Remove db file and remove connectDB export/import if auth is not enabled
  if (!config.auth) {
    const ext = config.language === "javascript" ? "js" : "ts";
    const dbPath = path.join(target, `src/config/db.${ext}`);
    if (fs.existsSync(dbPath)) {
      fs.rmSync(dbPath);
    }

    // Update index.(js|ts) to not export or require connectDB
    const indexPath = path.join(target, `src/config/index.${ext}`);
    if (fs.existsSync(indexPath)) {
      let indexContent = fs.readFileSync(indexPath, "utf8");
      if (ext === "ts") {
        indexContent = indexContent.replace(
          'export { connectDB } from "./db";\n',
          ""
        );
        // also remove any trailing references like `connectDB,` in exported objects
        indexContent = indexContent.replace(/connectDB,?/g, "");
      } else {
        indexContent = indexContent
          .replace('const { connectDB } = require("./db");', "")
          .replace(/connectDB,?/g, "");
      }
      fs.writeFileSync(indexPath, indexContent);
    }
  }

  // No TypeScript-to-JavaScript conversion — templates include language-specific variants
} else if (isInMicroserviceProject) {
  console.log(
    `\n${pc.cyan("🏗️  Adding service:")} ${pc.bold(servicesToCreate[0])}...\n`
  );
}

// Process services
if (isInMicroserviceProject || config.projectType === "microservice") {
  // Create shared folder for config and utils (only once)
  if (!isInMicroserviceProject) {
    const sharedDir = path.join(target, "shared");
    if (!fs.existsSync(sharedDir)) {
      console.log(
        `\n${pc.cyan("📦 Creating shared folder for config and utils...")}`
      );
      fs.mkdirSync(sharedDir, { recursive: true });

      // Copy config and utils from base template
      const baseConfigDir = path.join(base, "src", "config");
      const baseUtilsDir = path.join(base, "src", "utils");
      const sharedConfigDir = path.join(sharedDir, "config");
      const sharedUtilsDir = path.join(sharedDir, "utils");

      fs.cpSync(baseConfigDir, sharedConfigDir, { recursive: true });
      fs.cpSync(baseUtilsDir, sharedUtilsDir, { recursive: true });

      // Remove db files and strip connectDB exports/imports when auth is not enabled
      if (!config.auth) {
        for (const ext of ["ts", "js"]) {
          const sharedDbPath = path.join(sharedConfigDir, `db.${ext}`);
          if (fs.existsSync(sharedDbPath)) fs.rmSync(sharedDbPath);

          const sharedIndexPath = path.join(sharedConfigDir, `index.${ext}`);
          if (fs.existsSync(sharedIndexPath)) {
            let idx = fs.readFileSync(sharedIndexPath, "utf8");
            // Remove various export/import patterns referencing connectDB
            idx = idx.replace(
              /export\s*\{\s*connectDB\s*\}\s*from\s*["']\.\/db["'];?/g,
              ""
            );
            idx = idx.replace(
              /const\s*\{\s*connectDB\s*\}\s*=\s*require\(["']\.\/db["']\);?/g,
              ""
            );
            idx = idx.replace(
              /import\s*\{\s*connectDB\s*\}\s*from\s*["']\.\/db["'];?/g,
              ""
            );
            idx = idx.replace(/\bconnectDB,?\b/g, "");
            idx = idx.replace(/\n{3,}/g, "\n\n");
            fs.writeFileSync(sharedIndexPath, idx);
          }
        }
      }
      const ext = config.language === "javascript" ? "js" : "ts";

      // Update shared env.ts to include all service port environment variables
      const sharedEnvPath = path.join(sharedConfigDir, `env.${ext}`);
      if (fs.existsSync(sharedEnvPath)) {
        let envContent = fs.readFileSync(sharedEnvPath, "utf8");
        console.log(`\n${pc.cyan("🔧 Updating shared env configuration...")}`);

        // Build port environment variables for all services
        const allServices = ["gateway", "health-service"];
        if (config.auth) allServices.push("auth-service");

        const portEnvVars = allServices
          .map((service) => {
            const envVarName = `${service
              .toUpperCase()
              .replace(/-/g, "_")}_PORT`;
            // Don't add ! for JavaScript projects - it will cause syntax errors
            const assertion = config.language === "javascript" ? "" : "!";
            return `  ${envVarName}: process.env.${envVarName}${assertion},`;
          })
          .join("\n");

        // Replace PORT with service-specific ports
        envContent = envContent.replace(
          "  PORT: process.env.PORT!,",
          portEnvVars
        );

        // Add ALLOWED_ORIGIN if CORS is selected
        if (config.features && config.features.includes("cors")) {
          const assertion = config.language === "javascript" ? "" : "!";
          envContent = envContent.replace(
            "/*__ALLOWED_ORIGIN__*/",
            `ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN${assertion},`
          );
        } else {
          envContent = envContent.replace("/*__ALLOWED_ORIGIN__*/", "");
        }

        // Add MONGO_URI and JWT_SECRET if auth is enabled
        if (config.auth) {
          const assertion = config.language === "javascript" ? "" : "!";
          envContent = envContent.replace(
            "/*__MONGO_URI__*/",
            `MONGO_URI: process.env.MONGO_URI${assertion},`
          );
          envContent = envContent.replace(
            "/*__JWT_SECRET__*/",
            `JWT_SECRET: process.env.JWT_SECRET${assertion},`
          );
        } else {
          envContent = envContent.replace("/*__MONGO_URI__*/", "");
          envContent = envContent.replace("/*__JWT_SECRET__*/", "");
        }

        fs.writeFileSync(sharedEnvPath, envContent);
      }

      // Update shared config/index to conditionally export connectDB
      const sharedConfigIndexPath = path.join(sharedConfigDir, `index.${ext}`);
      if (fs.existsSync(sharedConfigIndexPath)) {
        let indexContent = fs.readFileSync(sharedConfigIndexPath, "utf8");
        if (!config.auth) {
          if (ext === "ts") {
            indexContent = indexContent.replace(
              'export { connectDB } from "./db";\n',
              ""
            );
          }
          indexContent = indexContent
            .replace('const { connectDB } = require("./db");', "")
            .replace("connectDB,", "");
          fs.writeFileSync(sharedConfigIndexPath, indexContent);
        }
      }

      // Update shared utils/logger to use shared config
      const sharedLoggerPath = path.join(sharedUtilsDir, `logger.${ext}`);
      if (fs.existsSync(sharedLoggerPath)) {
        console.log(
          `\n${pc.cyan("🔧 Updating shared logger to use shared config...")}`
        );
        let loggerContent = fs.readFileSync(sharedLoggerPath, "utf8");
        // Replace imports like: from '@/config'; or from "@/config" with relative import to shared config
        loggerContent = loggerContent.replace(
          /from\s+["']@\/config["'];?/g,
          "from '../config';"
        );
        fs.writeFileSync(sharedLoggerPath, loggerContent);
      }

      // Create shared package.json
      const sharedPackageJson = {
        name: "@shared/common",
        version: "1.0.0",
        type: "commonjs",
        dependencies: {
          dotenv: "^18.0.5",
        },
        exports: {
          "./config/*": "./config/*",
          "./utils/*": "./utils/*",
        },
      };
      fs.writeFileSync(
        path.join(sharedDir, "package.json"),
        JSON.stringify(sharedPackageJson, null, 2)
      );
    }
  }

  for (const serviceName of servicesToCreate) {
    const serviceRoot = path.join(target, "services", serviceName);

    // Check for exact or alternate folder conflicts (e.g., 'order' vs 'order-service')
    const altName = serviceName.endsWith("-service")
      ? serviceName.replace(/-service$/, "")
      : `${serviceName}-service`;
    const altPath = path.join(target, "services", altName);
    let conflictPath = null;
    if (fs.existsSync(serviceRoot)) conflictPath = serviceRoot;
    else if (fs.existsSync(altPath)) conflictPath = altPath;

    if (conflictPath) {
      const rel = path.relative(target, conflictPath);
      const resp = await prompts({
        type: "select",
        name: "action",
        message: `Service directory '${rel}' already exists and conflicts with requested '${serviceName}'. Choose action:`,
        choices: [
          { title: "Abort generation", value: "abort" },
          { title: `Skip creating '${serviceName}'`, value: "skip" },
          {
            title: `Overwrite '${rel}' with '${serviceName}'`,
            value: "overwrite",
          },
        ],
        initial: 0,
      });

      if (!resp.action || resp.action === "abort") {
        console.log(pc.red("Aborting."));
        process.exit(1);
      }
      if (resp.action === "skip") {
        console.log(pc.yellow(`Skipping ${serviceName}`));
        continue;
      }
      if (resp.action === "overwrite") {
        try {
          fs.rmSync(conflictPath, { recursive: true, force: true });
        } catch (e) {
          console.error(
            pc.red(`Failed to remove existing path: ${conflictPath}`)
          );
          process.exit(1);
        }
      }
    }

    console.log(`\n🔨 Setting up ${serviceName}...`);
    fs.cpSync(base, serviceRoot, { recursive: true });
    // track which services we actually created/overwrote so we can run setupService for them
    servicesToSetup.push(serviceName);

    // Remove .env and .env.example from microservices (environment variables come from docker-compose/pm2)
    const envPath = path.join(serviceRoot, ".env");
    const envExamplePath = path.join(serviceRoot, ".env.example");
    if (fs.existsSync(envPath)) fs.rmSync(envPath);
    if (fs.existsSync(envExamplePath)) fs.rmSync(envExamplePath);

    // Remove config and utils from service (they'll use shared) - except gateway handles it differently
    if (serviceName !== "gateway") {
      const serviceConfigDir = path.join(serviceRoot, "src", "config");
      const serviceUtilsDir = path.join(serviceRoot, "src", "utils");
      if (fs.existsSync(serviceConfigDir))
        fs.rmSync(serviceConfigDir, { recursive: true });
      if (fs.existsSync(serviceUtilsDir))
        fs.rmSync(serviceUtilsDir, { recursive: true });
    }
  }

  // Get all services first (needed for gateway routing)
  const servicesDir = path.join(target, "services");
  const existingServices = fs.existsSync(servicesDir)
    ? fs
        .readdirSync(servicesDir)
        .filter((f) => fs.statSync(path.join(servicesDir, f)).isDirectory())
    : [];
  // Include services we're about to create so port computation and gateway routing
  // are aware of newly added services when setting up files.
  const allServices = Array.from(
    new Set([...existingServices, ...servicesToSetup])
  );

  // Step 1: Setup all service files first (without installing dependencies)
  console.log(pc.cyan("\n⚙️  Setting up service files...\n"));
  const serviceConfigs = [];

  for (const serviceName of servicesToSetup) {
    const serviceRoot = path.join(target, "services", serviceName);
    const shouldIncludeAuth = isInMicroserviceProject
      ? config.auth
      : serviceName === "auth-service";
    const result = await setupService(
      config,
      serviceName,
      serviceRoot,
      shouldIncludeAuth,
      allServices,
      true // Skip install for now
    );
    serviceConfigs.push({
      serviceName,
      serviceRoot,
      deps: result.deps,
      devDeps: result.devDeps,
    });
  }

  // Remove per-service husky hooks and ensure a single root pre-commit hook
  try {
    const servicesDirPath = path.join(target, "services");
    const allServicesList = fs.existsSync(servicesDirPath)
      ? fs
          .readdirSync(servicesDirPath)
          .filter((f) =>
            fs.statSync(path.join(servicesDirPath, f)).isDirectory()
          )
      : [];

    // Remove `.husky` folders from each service
    for (const svc of allServicesList) {
      const svcHusky = path.join(servicesDirPath, svc, ".husky");
      if (fs.existsSync(svcHusky)) {
        fs.rmSync(svcHusky, { recursive: true, force: true });
      }
    }

    // Ensure root .husky/pre-commit exists at target
    const rootHuskyDir = path.join(target, ".husky");
    if (!fs.existsSync(rootHuskyDir))
      fs.mkdirSync(rootHuskyDir, { recursive: true });
    const preCommitPath = path.join(rootHuskyDir, "pre-commit");
    const preCommitContent =
      config.language === "typescript"
        ? 'set -e\n\necho "Checking format (prettier)..."\nnpm run check-format\n\necho "Running TypeScript type-check..."\nnpx tsc --noEmit\n\necho "Checking lint..."\nnpm run lint -- --max-warnings=0\n'
        : 'set -e\n\necho "Checking format (prettier)..."\nnpm run check-format\n\necho "Checking lint..."\nnpm run lint -- --max-warnings=0\n';
    fs.writeFileSync(preCommitPath, preCommitContent);
  } catch (err) {
    // Non-fatal; continue setup even if husky files couldn't be created/removed
  }

  // Step 2: Generate docker-compose/pm2 config and root files
  if (mode === "docker") {
    generateDockerCompose(
      target,
      allServices,
      config.sanitizedName,
      config.packageManager
    );
    copyDockerfile(target, servicesToSetup);
    copyDockerignore(target, servicesToSetup);
  } else {
    generatePm2Config(target, allServices);
  }

  if (config.packageManager === "pnpm") {
    generatePnpmWorkspace(target);
  }

  // Create root package.json for microservice monorepo if it doesn't exist
  const rootPackageJsonPath = path.join(target, "package.json");
  if (!fs.existsSync(rootPackageJsonPath)) {
    const isDotName =
      config.name === "." || config.name === "./" || config.name === ".\\";
    const rootName =
      (isDotName ? sanitizedName : config.name.replace(/\s+/g, "-")) ||
      sanitizedName;

    const rootPackageJson = {
      name: rootName,
      version: config.version || "1.0.0",
      description: config.description || "",
      private: true,
      scripts: {
        dev:
          mode === "docker"
            ? "docker-compose up"
            : "npx pm2 start pm2.config.js && npx pm2 logs",
        stop: mode === "docker" ? "docker-compose down" : "npx pm2 kill",
        restart:
          mode === "docker"
            ? "docker-compose restart"
            : "npx pm2 restart all && npx pm2 logs",
        lint: 'eslint "services/**/*.{js,ts,tsx}" "shared/**/*.{js,ts,tsx}"',
        format:
          'prettier --write "services/**/*.{js,ts,json}" "shared/**/*.{js,ts,json}"',
        "check-format":
          'prettier --check "services/**/*.{js,ts,json}" "shared/**/*.{js,ts,json}"',
        prepare: "husky install",
      },
      devDependencies: resolveDependencyVersions([
        "husky",
        "prettier",
        "@typescript-eslint/eslint-plugin",
        "@typescript-eslint/parser",
        "eslint",
        "eslint-config-prettier",
      ]),
    };

    // Add runtime dependencies for non-Docker (PM2) mode
    if (mode !== "docker") {
      rootPackageJson.dependencies = resolveDependencyVersions([
        "dotenv",
        "pm2",
        "ts-node",
        "tsconfig-paths",
      ]);
    }
    fs.writeFileSync(
      rootPackageJsonPath,
      JSON.stringify(rootPackageJson, null, 2) + "\n"
    );
  }

  // Ensure root lint/format config files exist (copy from template base if available), and remove any per-service copies
  try {
    const rootFiles = [".prettierrc", ".prettierignore", ".eslintrc.json"];
    for (const f of rootFiles) {
      const src = path.join(base, f);
      const dest = path.join(target, f);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest);
      } else if (!fs.existsSync(dest)) {
        // create minimal defaults
        if (f === ".prettierignore")
          fs.writeFileSync(dest, "node_modules\n" + "dist\n");
        else if (f === ".eslintrc.json")
          fs.writeFileSync(dest, JSON.stringify({ root: true }, null, 2));
        else fs.writeFileSync(dest, "{}");
      }
    }

    // Write eslint.config.js with recommended workspace config (overwrite)
    const eslintConfigPath = path.join(target, "eslint.config.js");

    // Build dynamic project list for TypeScript projects based on the services present
    const projectPaths = ["./tsconfig.json"];
    try {
      if (typeof allServices !== "undefined" && Array.isArray(allServices)) {
        for (const svc of allServices) {
          const svcTsPath = `./services/${svc}/tsconfig.json`;
          if (fs.existsSync(path.join(target, svcTsPath))) {
            projectPaths.push(svcTsPath);
          }
        }
      }
    } catch (e) {
      // non-fatal; fall back to default projectPaths containing only root tsconfig
    }

    const projectEntries = projectPaths
      .map((p) => `          "${p}",`)
      .join("\n");

    const eslintConfigContent = `const tsParser = require("@typescript-eslint/parser");\nconst tsPlugin = require("@typescript-eslint/eslint-plugin");\n\nmodule.exports = [\n  // Files/paths to ignore (replaces .eslintignore usage in flat config)\n  {\n    ignores: ["node_modules/**", "dist/**"],\n  },\n\n  // TypeScript rules for source files\n  {\n    files: ["services/**/*.{js,ts,tsx}", "shared/**/*.{js,ts,tsx}"],\n    languageOptions: {\n      parser: tsParser,\n      parserOptions: {\n        project: [\n${projectEntries}\n        ],\n        tsconfigRootDir: __dirname,\n        ecmaVersion: 2020,\n        sourceType: "module",\n      },\n    },\n    plugins: {\n      "@typescript-eslint": tsPlugin,\n    },\n    rules: {\n      // Disallow explicit 'any'\n      "@typescript-eslint/no-explicit-any": "error",\n\n      // You can add or tune more TypeScript rules here\n      "@typescript-eslint/explicit-module-boundary-types": "off",\n    },\n  },\n];\n`;
    fs.writeFileSync(eslintConfigPath, eslintConfigContent);

    // Remove per-service copies if they exist (already removed in setupService, but double-check)
    const servicesDirPath = path.join(target, "services");
    if (fs.existsSync(servicesDirPath)) {
      const svcs = fs
        .readdirSync(servicesDirPath)
        .filter((f) =>
          fs.statSync(path.join(servicesDirPath, f)).isDirectory()
        );
      for (const svc of svcs) {
        for (const f of [...rootFiles, "eslint.config.js"]) {
          const p = path.join(servicesDirPath, svc, f);
          if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
        }
      }
    }
  } catch (err) {
    // non-fatal
  }

  // Step 3: Generate README and create root configuration files
  if (!isInMicroserviceProject) {
    console.log(`\n${pc.cyan("📝 Generating README.md...")}\n`);
    const readmeContent = generateReadme(config);
    fs.writeFileSync(path.join(target, "README.md"), readmeContent);
    writeStarterWorkflow(target, config);
    writePullRequestTemplate(target, config);
    writeContributingGuide(target, config);
    writeDependabotConfig(target, config, allServices);

    // Rename gitignore to .gitignore (npm doesn't publish .gitignore files)
    for (const service of allServices) {
      const gitignorePath = path.join(servicesDir, service, "gitignore");
      const dotGitignorePath = path.join(servicesDir, service, ".gitignore");
      if (fs.existsSync(gitignorePath)) {
        fs.renameSync(gitignorePath, dotGitignorePath);
      }
    }

    // Create root .gitignore for microservices
    const rootGitignoreContent = `.env\nnode_modules\n`;
    fs.writeFileSync(path.join(target, ".gitignore"), rootGitignoreContent);

    // Create root .env and .env.example for microservices
    let rootENVContent = `# Environment Configuration\nNODE_ENV=development\n\n`;

    // Add port configuration for each service
    allServices.forEach((service, index) => {
      const isGateway = service === "gateway";
      const port = isGateway
        ? 4000
        : 4001 +
          allServices.filter((s, i) => s !== "gateway" && i < index).length;
      const envVarName = `${service.toUpperCase().replace(/-/g, "_")}_PORT`;
      const serviceName = service
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
      rootENVContent += `# ${serviceName}\n${envVarName}=${port}\n\n`;
    });

    fs.writeFileSync(path.join(target, ".env"), rootENVContent);
    fs.writeFileSync(path.join(target, ".env.example"), rootENVContent);

    // Create root tsconfig.json for microservices workspace
    const rootTsConfigContent = {
      compilerOptions: {
        target: "ES2020",
        module: "CommonJS",
        lib: ["ES2020"],
        moduleResolution: "node",
        esModuleInterop: true,
        skipLibCheck: true,
        strict: true,
        baseUrl: ".",
        paths: {
          "@/*": ["./*"],
        },
      },
      include: [],
      exclude: ["node_modules", "dist"],
      references: allServices.map((service) => ({
        path: `./services/${service}`,
      })),
    };
    fs.writeFileSync(
      path.join(target, "tsconfig.json"),
      JSON.stringify(rootTsConfigContent, null, 2) + "\n"
    );
  }

  // If we're adding a service into an existing microservice project,
  // ensure shared config and gateway are updated to reference the new service.
  if (isInMicroserviceProject) {
    try {
      const sharedConfigDir = path.join(target, "shared", "config");
      const languageExt = config.language === "javascript" ? "js" : "ts";
      const sharedEnvPath = path.join(sharedConfigDir, `env.${languageExt}`);

      if (fs.existsSync(sharedEnvPath)) {
        let envContent = fs.readFileSync(sharedEnvPath, "utf8");

        // Build port environment variables for all services
        const portEnvVars = allServices
          .map((service) => {
            const envVarName = `${service
              .toUpperCase()
              .replace(/-/g, "_")}_PORT`;
            const assertion = config.language === "javascript" ? "" : "!";
            return `  ${envVarName}: process.env.${envVarName}${assertion},`;
          })
          .join("\n");

        // Remove any existing *_PORT lines to avoid duplication
        envContent = envContent.replace(
          /^[ \t]*[A-Z0-9_]+_PORT:\s*process\.env\.[A-Z0-9_]+!?\,?\s*$/gim,
          ""
        );
        // Normalize multiple consecutive blank lines
        envContent = envContent.replace(/\n{2,}/g, "\n\n");

        // Attempt several fallback strategies to inject port variables:
        // 1. Replace explicit placeholder if present in template
        // 2. Insert right after the first object opening brace (or replace placeholder)
        if (envContent.includes("/*__PORTS__*/")) {
          envContent = envContent.replace(
            "/*__PORTS__*/",
            "/*__PORTS__*/\n" + portEnvVars
          );
        } else {
          // Fallback: find the opening brace of the exported ENV object and insert after it
          const braceIndex = envContent.indexOf("{");
          if (braceIndex !== -1) {
            const insertPos =
              envContent.indexOf("\n", braceIndex) + 1 || braceIndex + 1;
            // insert a stable placeholder comment followed by the ports block
            envContent =
              envContent.slice(0, insertPos) +
              "  /*__PORTS__*/\n" +
              portEnvVars +
              "\n" +
              envContent.slice(insertPos);
          } else {
            // Final fallback: append a placeholder and the ports to the end
            envContent = envContent + "\n/*__PORTS__*/\n" + portEnvVars;
          }
        }

        fs.writeFileSync(sharedEnvPath, envContent);
      }

      // Re-generate gateway routes if gateway exists (so new service gets proxied)
      const gatewayRoot = path.join(target, "services", "gateway");
      if (fs.existsSync(gatewayRoot)) {
        // Re-run setupService for gateway to rewrite app/server/env files
        await setupService(
          config,
          "gateway",
          gatewayRoot,
          config.auth,
          allServices,
          true
        );
      }

      // Update root .env and .env.example so newly added services have port entries
      try {
        const servicesDirPath = path.join(target, "services");
        const svcList = fs.existsSync(servicesDirPath)
          ? fs
              .readdirSync(servicesDirPath)
              .filter((f) =>
                fs.statSync(path.join(servicesDirPath, f)).isDirectory()
              )
          : allServices;

        // Update only .env.example: preserve runtime .env (don't overwrite user changes)
        try {
          const envExamplePath = path.join(target, ".env.example");
          const servicesPorts = svcList.map((service, index) => {
            const isGateway = service === "gateway";
            const port = isGateway
              ? 4000
              : 4001 +
                svcList.filter((s, i) => s !== "gateway" && i < index).length;
            const envVarName = `${service
              .toUpperCase()
              .replace(/-/g, "_")}_PORT`;
            const serviceNamePretty = service
              .split("-")
              .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
              .join(" ");
            return `# ${serviceNamePretty}\n${envVarName}=${port}\n`;
          });

          const portsBlock = servicesPorts.join("\n");

          let exampleContent = "";
          if (fs.existsSync(envExamplePath)) {
            exampleContent = fs.readFileSync(envExamplePath, "utf8");

            // Remove existing *_PORT lines and any immediate preceding single-line comment
            const lines = exampleContent.split(/\r?\n/);
            const filtered = [];
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              const next = lines[i + 1];
              if (next && /^[A-Z0-9_]+_PORT=/.test(next.trim())) {
                // skip this line if it's a comment immediately preceding a _PORT assignment
                i++; // skip next as well
                continue;
              }
              if (/^[A-Z0-9_]+_PORT=/.test(line.trim())) {
                // skip existing port assignment
                continue;
              }
              filtered.push(line);
            }

            exampleContent = filtered.join("\n");
          } else {
            // create minimal header if example file doesn't exist
            exampleContent = `# Environment Configuration\nNODE_ENV=development\n\n`;
          }

          // Ensure NODE_ENV line exists and insert portsBlock after it
          const nodeEnvRegex = /^NODE_ENV=.*$/m;
          if (nodeEnvRegex.test(exampleContent)) {
            exampleContent = exampleContent.replace(
              nodeEnvRegex,
              (m) => `${m}\n\n${portsBlock}\n`
            );
          } else {
            // Prepend header and ports
            exampleContent =
              `# Environment Configuration\nNODE_ENV=development\n\n${portsBlock}\n` +
              exampleContent;
          }

          fs.writeFileSync(envExamplePath, exampleContent);
          // Inform the user about the new ports and remind them to update their runtime .env if needed
          try {
            console.log(
              pc.cyan("\n🔧 Updated .env.example with service port entries:\n")
            );
            console.log(pc.green(portsBlock));
            console.log(
              pc.dim(
                "If you keep a runtime .env with custom overrides, do NOT overwrite it.\nPlease copy any new *_PORT entries from .env.example into .env as appropriate."
              )
            );
          } catch (e) {
            // non-fatal if logging fails
          }
        } catch (e) {
          // non-fatal
        }
      } catch (e) {
        // non-fatal
      }
    } catch (e) {
      // non-fatal; continue even if updating shared/gateway fails
    }
  }

  // Step 5: Install dependencies for all services
  config.failedInstalls = [];
  if (config.skipInstall) {
    console.log(
      pc.yellow(
        `\n⏭️  Skipping automatic dependency installation as requested.\n`
      )
    );
    config.allInstallsSucceeded = false;
  } else {
    console.log(pc.cyan("\n📦 Installing dependencies for all services...\n"));
    let allInstallsSucceeded = true;

    const sharedDir = path.join(target, "shared");
    if (
      !isInMicroserviceProject &&
      fs.existsSync(path.join(sharedDir, "package.json"))
    ) {
      console.log(pc.cyan(`\n📦 Installing dependencies for shared...\n`));
      try {
        execSync(pm.install, { cwd: sharedDir, stdio: "inherit" });
      } catch (error) {
        allInstallsSucceeded = false;
        config.failedInstalls.push("shared");
        const relShared = (
          path.relative(process.cwd(), sharedDir) || "."
        ).replace(/\\/g, "/");
        console.error(
          pc.red(`\n❌ Failed to install dependencies for shared`)
        );
        console.error(pc.dim(`\nYou can install them later by running:`));
        console.error(pc.cyan(`   cd ${relShared} && ${pm.install}\n`));
      }
    }

    for (const { serviceName, serviceRoot, deps, devDeps } of serviceConfigs) {
      console.log(
        pc.cyan(`\n📦 Installing dependencies for ${serviceName}...\n`)
      );

      try {
        execSync(pm.install, { cwd: serviceRoot, stdio: "inherit" });
      } catch (error) {
        allInstallsSucceeded = false;
        config.failedInstalls.push(`services/${serviceName}`);
        const relService = (
          path.relative(process.cwd(), serviceRoot) || "."
        ).replace(/\\/g, "/");
        console.error(
          pc.red(`\n❌ Failed to install dependencies for ${serviceName}`)
        );
        console.error(pc.dim(`\nYou can install them later by running:`));
        console.error(pc.cyan(`   cd ${relService} && ${pm.install}\n`));
      }
    }

    // Store for later use
    config.allInstallsSucceeded = allInstallsSucceeded;
  }
} else {
  // Generate monolith files first; defer installation to the final step below
  config.monolithSetupResult = await setupService(
    config,
    null,
    target,
    true,
    [],
    true
  );
  config.installSucceeded = false;
}

// Generate README.md for monolith (microservices already done above)
if (!isInMicroserviceProject && config.projectType === "monolith") {
  console.log(`\n${pc.cyan("📝 Generating README.md...")}\n`);
  const readmeContent = generateReadme(config);
  fs.writeFileSync(path.join(target, "README.md"), readmeContent);
  writeStarterWorkflow(target, config);
  writePullRequestTemplate(target, config);
  writeContributingGuide(target, config);
  writeDependabotConfig(target, config);

  // Rename gitignore to .gitignore (npm doesn't publish .gitignore files)
  const gitignorePath = path.join(target, "gitignore");
  const dotGitignorePath = path.join(target, ".gitignore");
  if (fs.existsSync(gitignorePath)) {
    fs.renameSync(gitignorePath, dotGitignorePath);
  }

  // Generate .env from .env.example for monolith only
  console.log(`${pc.cyan("📄 Setting up environment files...")}\n`);
  try {
    const rootEnvExamplePath = path.join(target, ".env.example");
    const rootEnvPath = path.join(target, ".env");
    if (fs.existsSync(rootEnvExamplePath) && !fs.existsSync(rootEnvPath)) {
      fs.copyFileSync(rootEnvExamplePath, rootEnvPath);
    }
  } catch (err) {
    // Non-fatal; proceed even if we fail to write env files
  }
}

// Install monolith dependencies last, after all files have been generated.
if (!isInMicroserviceProject && config.projectType === "monolith") {
  if (config.skipInstall) {
    console.log(
      pc.yellow(
        `\n⏭️  Skipping automatic dependency installation as requested.\n`
      )
    );
  } else {
    try {
      console.log(
        pc.cyan(`\n📦 Installing dependencies for ${sanitizedName}...\n`)
      );
      execSync(pm.install, { cwd: target, stdio: "inherit" });
      config.installSucceeded = true;
    } catch (error) {
      config.installSucceeded = false;
      const relTarget = (path.relative(process.cwd(), target) || ".").replace(
        /\\/g,
        "/"
      );
      console.error(pc.red("\n❌ Failed to install monolith dependencies"));
      console.error(pc.dim(`\nYou can install them later by running:`));
      console.error(pc.cyan(`   cd ${relTarget} && ${pm.install}\n`));

      if (
        error?.code === "ENOSPC" ||
        /no space left on device/i.test(error?.message || "")
      ) {
        console.error(
          pc.red(
            "\n🛑 Generation stopped because the disk is full. Free up space and run the generator again.\n"
          )
        );
        process.exit(1);
      }
    }
  }

  // Safety net: ensure eslint.config.js exists in generated monolith projects
  const templateEslintConfig = path.join(base, "eslint.config.js");
  const generatedEslintConfig = path.join(target, "eslint.config.js");
  if (
    fs.existsSync(templateEslintConfig) &&
    !fs.existsSync(generatedEslintConfig)
  ) {
    fs.copyFileSync(templateEslintConfig, generatedEslintConfig);
  }
}

// Initialize git and Husky
if (!isInMicroserviceProject) {
  execSync("git init", { cwd: target, stdio: "inherit" });

  // Install husky and other devDeps and setup at root level
  if (config.projectType === "microservice") {
    if (config.allInstallsSucceeded && !config.skipInstall) {
      console.log("\n📦 Installing dependencies at root level...\n");
      try {
        execSync(pm.install, { cwd: target, stdio: "inherit" });
        console.log("\n🔧 Setting up Husky...\n");
        execSync(pm.prepare, { cwd: target, stdio: "inherit" });
      } catch (error) {
        console.log("\n⚠️  Husky setup failed\n");
      }
      // Run format after successful install
      console.log(pc.cyan("\n🎨 Formatting code...\n"));
      try {
        execSync(pm.run("format"), { cwd: target, stdio: "inherit" });
      } catch (formatError) {
        console.warn(
          pc.yellow(
            `⚠️  Warning: Code formatting failed. You can run it manually later with: ${pm.run(
              "format"
            )}\n`
          )
        );
      }
    } else {
      console.log(
        `\n⚠️  Husky setup skipped (run '${pm.install} && ${pm.prepare}' after fixing service dependencies)\n`
      );
    }
  } else if (config.projectType === "monolith") {
    // Only setup Husky if installation succeeded
    if (config.installSucceeded && !config.skipInstall) {
      console.log(`\n${pc.cyan("🔧 Setting up Husky...")}\n`);
      try {
        execSync(pm.prepare, { cwd: target, stdio: "inherit" });
      } catch (error) {
        console.log(
          `\n${pc.yellow("⚠️  Husky setup failed")} ${pc.dim(
            `(run '${pm.prepare}' manually after fixing dependencies)`
          )}\n`
        );
      }
    } else {
      console.log(
        `\n${pc.yellow("⚠️  Husky setup skipped")} ${pc.dim(
          `(run '${pm.install} && ${pm.prepare}' to set up git hooks)`
        )}\n`
      );
    }
  }
}

// Success messages
const servicesDir = path.join(target, "services");
const allServices = fs.existsSync(servicesDir)
  ? fs
      .readdirSync(servicesDir)
      .filter((f) => fs.statSync(path.join(servicesDir, f)).isDirectory())
  : servicesToCreate;
// Update root README when adding services to an existing microservice project
if (isInMicroserviceProject) {
  try {
    const readmeContent = generateReadme({ ...config, allServices });
    fs.writeFileSync(path.join(target, "README.md"), readmeContent);
    console.log(`\n${pc.cyan("📝 Updated README.md with new services")}`);
  } catch (e) {
    // non-fatal
  }
}

if (isInMicroserviceProject) {
  if (servicesToSetup.length > 0) {
    console.log(
      `\n${pc.green("✅ Service")} ${pc.bold(servicesToSetup[0])} ${pc.green(
        "added successfully!"
      )}`
    );
  } else {
    console.log(
      pc.yellow("\n⚠️  No new service was created (skipped by your selection).")
    );
  }
  console.log(`\n${pc.cyan("📦 All services:")} ${allServices.join(", ")}`);
  console.log(`\n${pc.blue("💡 Next steps:")}`);
  console.log(
    `   ${pc.dim("1.")} Start services: ${pc.bold(preferredPmCmds.dev)}`
  );
} else if (config.projectType === "microservice") {
  console.log(`\n${pc.green("✅ Microservice Backend created successfully!")}`);
  console.log(
    `\n${pc.cyan("📦 Created services:")} ${servicesToCreate.join(", ")}`
  );
  console.log(`\n${pc.blue("💡 Next steps:")}`);
  const isCurrentDir = target === process.cwd();
  let step = 1;
  if (!isCurrentDir) {
    console.log(`   ${pc.dim(`${step++}.`)} cd ${pc.bold(sanitizedName)}`);
  }
  if (config.skipInstall || !config.allInstallsSucceeded) {
    if (config.packageManager === "pnpm") {
      console.log(
        `   ${pc.dim(`${step++}.`)} Install dependencies: ${pc.bold(
          preferredPmCmds.install
        )}`
      );
    } else {
      const installTargets = config.skipInstall
        ? [
            ...(fs.existsSync(path.join(target, "shared", "package.json"))
              ? ["shared"]
              : []),
            ...servicesToCreate.map((s) => `services/${s}`),
          ]
        : config.failedInstalls || [];
      console.log(`   ${pc.dim(`${step++}.`)} Install dependencies:`);
      console.log(
        `      ${pc.bold(
          `${preferredPmCmds.install} && ${preferredPmCmds.prepare}`
        )}`
      );
      for (const subpath of installTargets) {
        const up = Array(subpath.split("/").length).fill("..").join("/");
        console.log(
          `      ${pc.bold(
            `cd ${subpath} && ${preferredPmCmds.install} && cd ${up}`
          )}`
        );
      }
    }
  }
  console.log(
    `   ${pc.dim(`${step++}.`)} Start services: ${pc.bold(preferredPmCmds.dev)}`
  );
} else {
  console.log(`\n${pc.green("✅ Monolith Backend created successfully!")}`);
  console.log(`\n${pc.blue("💡 Next steps:")}`);
  const isCurrentDir = target === process.cwd();
  let step = 1;
  if (!isCurrentDir) {
    console.log(`   ${pc.dim(`${step++}.`)} cd ${pc.bold(sanitizedName)}`);
  }
  if (config.skipInstall || !config.installSucceeded) {
    console.log(
      `   ${pc.dim(`${step++}.`)} Install dependencies: ${pc.bold(
        `${preferredPmCmds.install} && ${preferredPmCmds.prepare}`
      )}`
    );
  }
  console.log(
    `   ${pc.dim(`${step++}.`)} Start server: ${pc.bold(preferredPmCmds.dev)}`
  );
}
// Post-processing: ensure shared config does not export/connect to DB when auth is disabled
try {
  if (!config.auth) {
    const sharedConfigDir = path.join(target, "shared", "config");
    if (fs.existsSync(sharedConfigDir)) {
      for (const ext of ["ts", "js"]) {
        const idxPath = path.join(sharedConfigDir, `index.${ext}`);
        if (!fs.existsSync(idxPath)) continue;
        let idxContent = fs.readFileSync(idxPath, "utf8");
        // Remove various connectDB export/import patterns
        idxContent = idxContent.replace(
          /export\s*\{\s*connectDB\s*\}\s*from\s*["']\.\/db["'];?/g,
          ""
        );
        idxContent = idxContent.replace(
          /import\s*\{\s*connectDB\s*\}\s*from\s*["']\.\/db["'];?/g,
          ""
        );
        idxContent = idxContent.replace(
          /const\s*\{\s*connectDB\s*\}\s*=\s*require\(["']\.\/db["']\);?/g,
          ""
        );
        // Remove any remaining connectDB identifiers (commas/newlines)
        idxContent = idxContent.replace(/connectDB,?/g, "");
        // Normalize multiple blank lines
        idxContent = idxContent.replace(/\n{3,}/g, "\n\n");
        fs.writeFileSync(idxPath, idxContent);
      }
    }
  }
} catch (e) {
  // non-fatal
}
