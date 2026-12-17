import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateApiDomainExtension,
  type ApiDomainExtension,
  type DomainMcpToolDef,
} from '../src/index.ts';

function createBaseExtension(overrides: Partial<ApiDomainExtension> = {}): ApiDomainExtension {
  return {
    domainId: 'oltp-demo',
    ...overrides,
  };
}

describe('CBI-115 contracts: writable MCP tools & registerRoutes SPI validation', () => {
  test('accepts valid writable MCP tool with explicit readOnly: false, dataSourceKey, requiredAction, and execute', () => {
    const writeTool: DomainMcpToolDef = {
      name: 'create_work_order',
      description: 'Create a work order record',
      readOnly: false,
      dataSourceKey: 'work_orders',
      requiredAction: 'create',
      destructiveHint: false,
      idempotentHint: false,
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      execute: async () => ({ ok: true }),
    };

    const res = validateApiDomainExtension(
      createBaseExtension({
        mcpTools: [writeTool],
        registerRoutes: (router) => {
          router.get('/work-orders', (_req, _res, ctx) => {
            ctx.sendJson(200, { ok: true });
          });
        },
      }),
    );

    assert.equal(res.ok, true, `Expected valid writable extension, got issues: ${JSON.stringify(res.issues)}`);
    assert.equal(res.issues.length, 0);
  });

  test('fails closed when readOnly: false omits dataSourceKey, requiredAction, execute, or uses read action', () => {
    const missingDs: DomainMcpToolDef = {
      name: 'bad_missing_ds',
      description: 'Missing dataSourceKey',
      readOnly: false,
      requiredAction: 'create',
      execute: async () => ({ ok: true }),
    };
    const readAction: DomainMcpToolDef = {
      name: 'bad_read_action',
      description: 'Writable tool with read action',
      readOnly: false,
      dataSourceKey: 'work_orders',
      requiredAction: 'read',
      execute: async () => ({ ok: true }),
    };
    const missingExec: DomainMcpToolDef = {
      name: 'bad_missing_exec',
      description: 'Missing execute',
      readOnly: false,
      dataSourceKey: 'work_orders',
      requiredAction: 'update',
    };

    for (const badTool of [missingDs, readAction, missingExec]) {
      const res = validateApiDomainExtension(createBaseExtension({ mcpTools: [badTool] }));
      assert.equal(res.ok, false, `Expected ${badTool.name} to fail validation`);
      assert.equal(
        res.issues.some((i) => i.code === 'MCP_TOOL_READONLY_REQUIRED'),
        true,
        `Expected MCP_TOOL_READONLY_REQUIRED for ${badTool.name}`,
      );
    }
  });

  test('rejects non-function registerRoutes fail-closed', () => {
    const ext = createBaseExtension({
      registerRoutes: 'not-a-function' as unknown as ApiDomainExtension['registerRoutes'],
    });
    const res = validateApiDomainExtension(ext);
    assert.equal(res.ok, false);
    assert.equal(
      res.issues.some((i) => i.code === 'API_EXT_INVALID_REGISTER_ROUTES'),
      true,
    );
  });
});
