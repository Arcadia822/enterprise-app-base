import type { ApiDomainExtension, DomainMcpToolDef } from '@local-bi/contracts';
import { createStarterMcpTools, STARTER_MCP_TOOL_NAME_SET } from './starter-tools.ts';

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

export class McpReadOnlyViolationError extends Error {
  readonly code = 'MCP_READONLY_VIOLATION' as const;

  constructor(message: string) {
    super(message);
    this.name = 'McpReadOnlyViolationError';
  }
}

export class McpToolNotFoundError extends Error {
  readonly code = 'MCP_TOOL_NOT_FOUND' as const;

  constructor(message: string) {
    super(message);
    this.name = 'McpToolNotFoundError';
  }
}

export function assertReadOnlyToolFlag(tool: unknown, label: string): void {
  if (tool === null || typeof tool !== 'object') {
    throw new McpReadOnlyViolationError(`${label} must be a non-null object with readOnly: true`);
  }
  const desc = Object.getOwnPropertyDescriptor(tool, 'readOnly');
  if (!desc || desc.get || desc.set || desc.value !== true) {
    throw new McpReadOnlyViolationError(
      `${label} must declare an own data property readOnly: true (inherited, getter, or non-true values are rejected)`,
    );
  }
}

export function assertValidMcpToolFlag(
  tool: unknown,
  label: string,
  expectedReadOnly?: boolean,
): boolean {
  if (tool === null || typeof tool !== 'object') {
    throw new McpReadOnlyViolationError(
      `${label} must be a non-null object declaring an own boolean readOnly property`,
    );
  }
  const desc = Object.getOwnPropertyDescriptor(tool, 'readOnly');
  if (!desc || desc.get || desc.set || typeof desc.value !== 'boolean') {
    throw new McpReadOnlyViolationError(
      `${label} must declare an own boolean data property readOnly (inherited, getter, missing, or non-boolean values are rejected)`,
    );
  }
  const isReadOnly = desc.value;
  if (expectedReadOnly !== undefined && isReadOnly !== expectedReadOnly) {
    throw new McpReadOnlyViolationError(
      `${label} runtime readOnly flag tampered (expected ${String(expectedReadOnly)}, got ${String(isReadOnly)})`,
    );
  }
  if (!isReadOnly) {
    const candidate = tool as Partial<DomainMcpToolDef>;
    const dsKey = typeof candidate.dataSourceKey === 'string' ? candidate.dataSourceKey.trim() : '';
    const reqAction =
      typeof candidate.requiredAction === 'string' ? candidate.requiredAction.trim() : '';
    if (
      !dsKey ||
      !reqAction ||
      reqAction.toLowerCase() === 'read' ||
      typeof candidate.execute !== 'function'
    ) {
      throw new McpReadOnlyViolationError(
        `${label} declares readOnly: false without required non-empty dataSourceKey, non-read requiredAction, and execute handler`,
      );
    }
  }
  return isReadOnly;
}

export interface CreateMcpToolRegistryOptions {
  readonly includeStarterTools?: boolean;
}

export interface McpToolRegistry {
  list(): readonly DomainMcpToolDef[];
  get(name: string): DomainMcpToolDef | undefined;
  verifyLiveReadOnly(name: string, domainExtension: ApiDomainExtension): DomainMcpToolDef;
}

export function createMcpToolRegistry(
  domainExtension: ApiDomainExtension,
  options?: CreateMcpToolRegistryOptions,
): McpToolRegistry {
  const rawMcpTools = domainExtension.mcpTools ?? [];
  if (!Array.isArray(rawMcpTools)) {
    throw new McpReadOnlyViolationError('domainExtension.mcpTools must be an array');
  }

  const includeStarterTools = options?.includeStarterTools !== false;
  const domainSlices = domainExtension.slices ?? [];
  const domainColumnWhitelists = domainExtension.columnWhitelists ?? {};
  const sliceNames = new Set(domainSlices.map((s) => s.name));
  const toolsByName = new Map<string, DomainMcpToolDef>();
  const starterToolNames = new Set<string>();
  const frozenList: DomainMcpToolDef[] = [];

  for (let i = 0; i < rawMcpTools.length; i += 1) {
    const rawTool = rawMcpTools[i];
    const label = `mcpTools[${i}]`;
    assertValidMcpToolFlag(rawTool, label);

    if (typeof rawTool.name !== 'string' || !TOOL_NAME_PATTERN.test(rawTool.name)) {
      throw new Error(
        `Invalid MCP tool name at ${label}: expected /^[a-z][a-z0-9_]{1,63}$/`,
      );
    }
    if (includeStarterTools && STARTER_MCP_TOOL_NAME_SET.has(rawTool.name)) {
      throw new Error(
        `Domain MCP tool "${rawTool.name}" at ${label} conflicts with a reserved Starter MCP tool name`,
      );
    }
    if (toolsByName.has(rawTool.name)) {
      throw new Error(`Duplicate MCP tool name "${rawTool.name}" at ${label}`);
    }
    if (typeof rawTool.description !== 'string' || rawTool.description.trim().length === 0) {
      throw new Error(`MCP tool "${rawTool.name}" requires a non-empty description`);
    }
    if (rawTool.targetKind !== undefined) {
      if (
        typeof rawTool.targetKind !== 'string' ||
        !Object.hasOwn(domainColumnWhitelists, rawTool.targetKind)
      ) {
        throw new Error(
          `MCP tool "${rawTool.name}" references unknown targetKind "${String(rawTool.targetKind)}"`,
        );
      }
    }
    if (rawTool.sliceName !== undefined) {
      if (typeof rawTool.sliceName !== 'string' || !sliceNames.has(rawTool.sliceName)) {
        throw new Error(
          `MCP tool "${rawTool.name}" references unknown sliceName "${String(rawTool.sliceName)}"`,
        );
      }
    }
    if (rawTool.cerbosAction !== undefined) {
      if (typeof rawTool.cerbosAction !== 'string' || rawTool.cerbosAction.trim().length === 0) {
        throw new Error(`MCP tool "${rawTool.name}" has invalid cerbosAction`);
      }
    }
    if (rawTool.inputSchema !== undefined) {
      if (
        rawTool.inputSchema === null ||
        typeof rawTool.inputSchema !== 'object' ||
        Array.isArray(rawTool.inputSchema)
      ) {
        throw new Error(`MCP tool "${rawTool.name}" inputSchema must be a plain object`);
      }
    }
    if (rawTool.execute !== undefined && typeof rawTool.execute !== 'function') {
      throw new Error(`MCP tool "${rawTool.name}" execute must be a function`);
    }

    const frozenTool = Object.freeze({
      ...rawTool,
      tier: rawTool.tier ?? 'domain',
    }) as DomainMcpToolDef;
    toolsByName.set(frozenTool.name, frozenTool);
    frozenList.push(frozenTool);
  }

  if (includeStarterTools) {
    const starterTools = createStarterMcpTools();
    for (const starterTool of starterTools) {
      assertReadOnlyToolFlag(starterTool, `starterTools["${starterTool.name}"]`);
      toolsByName.set(starterTool.name, starterTool);
      starterToolNames.add(starterTool.name);
      frozenList.push(starterTool);
    }
  }

  const sealedList = Object.freeze(frozenList);

  return {
    list(): readonly DomainMcpToolDef[] {
      return sealedList;
    },
    get(name: string): DomainMcpToolDef | undefined {
      return toolsByName.get(name);
    },
    verifyLiveReadOnly(name: string, liveExtension: ApiDomainExtension): DomainMcpToolDef {
      const registered = toolsByName.get(name);
      if (!registered) {
        throw new McpToolNotFoundError(`Unknown MCP tool "${name}"`);
      }
      if (starterToolNames.has(name)) {
        assertReadOnlyToolFlag(registered, `starterTools["${name}"]`);
        return registered;
      }
      const liveTool = Array.isArray(liveExtension.mcpTools)
        ? liveExtension.mcpTools.find((entry) => entry !== null && typeof entry === 'object' && entry.name === name)
        : undefined;
      assertValidMcpToolFlag(liveTool, `mcpTools["${name}"]`, registered.readOnly);
      if (registered.readOnly === false && liveTool) {
        if (
          liveTool.dataSourceKey !== registered.dataSourceKey ||
          liveTool.requiredAction !== registered.requiredAction
        ) {
          throw new McpReadOnlyViolationError(
            `mcpTools["${name}"] write authorization metadata was tampered at runtime`,
          );
        }
      }
      return registered;
    },
  };
}
