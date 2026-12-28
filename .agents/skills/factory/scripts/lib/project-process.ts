import { constants } from 'node:fs';
import { access, opendir, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 24;
const MAX_SOURCES = 1_000;
const MAX_WARNINGS = 100;

const excluded: Record<string, true> = {
  '.factory': true, '.factory-state': true, '.factory-runs': true, '.git': true, '.hg': true, '.svn': true, '.worktrees': true,
  '.cache': true, '.next': true, '.nuxt': true, '.output': true, '.turbo': true, '.venv': true, '__pycache__': true,
  bower_components: true, coverage: true, dist: true, node_modules: true, target: true, vendor: true, venv: true,
};
const harnesses: Record<string, true> = {
  '.agents': true, '.claude': true, '.codex': true, '.copilot': true, '.cursor': true, '.gemini': true, '.github': true,
  '.opencode': true, '.omp': true, '.roo': true, '.windsurf': true, '.kiro': true,
};
const harnessInstructionDirs: Record<string, true> = {
  agent: true, agents: true, commands: true, command: true, instructions: true, prompts: true, rules: true, steering: true, workflows: true,
};
const instructionNames: Record<string, true> = {
  'agents.md': true, 'agents.override.md': true, 'claude.md': true, 'claude.local.md': true, 'gemini.md': true,
  'qwen.md': true, 'qwen.local.md': true, 'copilot-instructions.md': true, '.cursorrules': true, '.clinerules': true,
  '.windsurfrules': true, '.roorules': true,
};
const docDirs: Record<string, true> = {
  doc: true, docs: true, documentation: true, workflow: true, workflows: true, runbook: true, runbooks: true,
  procedure: true, procedures: true, handbook: true, playbook: true, playbooks: true, pull_request_template: true,
};
const textExtensions: Record<string, true> = {
  '.md': true, '.mdx': true, '.markdown': true, '.rst': true, '.adoc': true, '.asciidoc': true, '.org': true, '.txt': true,
};
const workflowExtensions: Record<string, true> = { '.yaml': true, '.yml': true, '.json': true, '.toml': true, '.bpmn': true };
const extensionlessDocs: Record<string, true> = {
  readme: true, contributing: true, install: true, hacking: true, maintainers: true, runbook: true, workflow: true, procedure: true, pull_request_template: true,
};

interface Source {
  path: string;
  kind: 'instruction' | 'document' | 'skill';
}

function sourceKind(name: string, inSkills: boolean, inInstructions: boolean, inDocs: boolean, atRoot: boolean): Source['kind'] | null {
  const extension = extname(name);
  if (name === 'skill.md' && inSkills) return 'skill';
  const text = Object.hasOwn(textExtensions, extension);
  if (Object.hasOwn(instructionNames, name) || (inInstructions && (text || extension === '.mdc' || extension === '.toml'))) {
    return 'instruction';
  }
  if (((atRoot || inDocs) && (text || Object.hasOwn(extensionlessDocs, name))) || (inDocs && Object.hasOwn(workflowExtensions, extension))) {
    return 'document';
  }
  return null;
}

/** Inspect project-relative paths only. Dirents identify symlinks without opening their targets. */
export async function discoverProjectProcess(project: string): Promise<{ sources: Source[]; warnings: string[] }> {
  const sources: Source[] = [];
  const warnings: string[] = [];
  let omittedWarnings = 0;
  function warn(message: string) {
    if (warnings.length < MAX_WARNINGS) warnings.push(message);
    else omittedWarnings++;
  }

  let root: string;
  try {
    root = await realpath(project);
  } catch {
    return { sources, warnings: ['Unable to resolve the project directory for process discovery.'] };
  }

  const directories = [{ path: '', depth: 0, harness: false, skills: false, instructions: false, docs: false }];
  let entries = 0;
  scan: for (const directory of directories) {
    const directoryPath = join(root, directory.path);
    try {
      if (directory.path && await realpath(directoryPath) !== directoryPath) {
        warn(`Skipped linked directory ${JSON.stringify(directory.path)}.`);
        continue;
      }
      for await (const entry of await opendir(directoryPath)) {
        if (++entries > MAX_ENTRIES) {
          warn(`Project process scan stopped after ${MAX_ENTRIES} directory entries.`);
          break scan;
        }
        const name = entry.name.toLowerCase();
        if (Object.hasOwn(excluded, name)) continue;
        const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          warn(`Skipped symbolic link ${JSON.stringify(path)}.`);
          continue;
        }
        if (entry.isDirectory()) {
          // Ignore unrelated hidden directories, while allowing harness directories and their contents.
          const harness = Object.hasOwn(harnesses, name);
          if (directory.harness && name === 'worktrees') continue;
          if (name.startsWith('.') && !harness && name !== '.clinerules' && !directory.harness) continue;
          if (directory.depth === MAX_DEPTH) {
            warn(`Skipped directory ${JSON.stringify(path)} at the depth limit (${MAX_DEPTH}).`);
            continue;
          }
          directories.push({
            path,
            depth: directory.depth + 1,
            harness: directory.harness || harness,
            skills: directory.skills || (name === 'skills' && (directory.harness || directory.depth === 0)),
            instructions: directory.instructions || name === '.clinerules'
              || (directory.harness && (Object.hasOwn(harnessInstructionDirs, name) || name.startsWith('rules-'))),
            docs: directory.docs || Object.hasOwn(docDirs, name),
          });
          continue;
        }
        const githubTemplate = basename(directory.path).toLowerCase() === '.github'
          && /^pull_request_template(?:\.md)?$/.test(name);
        const kind = entry.isFile()
          ? sourceKind(name, directory.skills, directory.instructions, directory.docs || githubTemplate, directory.depth === 0)
          : null;
        if (!kind) continue;
        if (sources.length === MAX_SOURCES) {
          warn(`Project process scan stopped after ${MAX_SOURCES} candidate sources.`);
          break scan;
        }
        try {
          const candidatePath = join(root, path);
          if (await realpath(candidatePath) !== candidatePath) {
            warn(`Skipped linked candidate ${JSON.stringify(path)}.`);
            continue;
          }
          await access(candidatePath, constants.R_OK);
          sources.push({ path, kind });
        } catch {
          warn(`Unable to read candidate source ${JSON.stringify(path)}.`);
        }
      }
    } catch {
      warn(`Unable to scan directory ${JSON.stringify(directory.path || '.')}.`);
    }
  }
  sources.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (omittedWarnings) warnings.push(`${omittedWarnings} additional project process warnings omitted.`);
  return { sources, warnings };
}
