import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMockIdentityProvider } from '../src/auth/mock-provider.ts';

describe('MockIdentityProvider pre-login persona role badge propagation', () => {
  test('propagates role, bilingual/string roleLabel, and valid roleTone onto MockPersonaSummary', () => {
    const provider = createMockIdentityProvider({
      mockUsers: [
        {
          personaId: 'synth-admin',
          role: 'platform_admin',
          roleLabel: { zh: '系统管理员', en: 'System Admin' },
          roleTone: 'accent',
        },
        {
          personaId: 'synth-analyst',
          role: 'ops_inspector',
          roleLabel: 'Inspector Lead',
          roleTone: 'info',
        },
        {
          personaId: 'synth-viewer',
          role: 'rectification_owner',
          roleLabel: { zh: '整改负责人', en: '' },
          roleTone: 'warning',
        },
      ],
    });

    const personas = provider.listSyntheticPersonas!();
    const admin = personas.find((p) => p.personaId === 'synth-admin')!;
    const analyst = personas.find((p) => p.personaId === 'synth-analyst')!;
    const viewer = personas.find((p) => p.personaId === 'synth-viewer')!;

    assert.equal(admin.role, 'platform_admin');
    assert.deepEqual(admin.roleLabel, { zh: '系统管理员', en: 'System Admin' });
    assert.equal(admin.roleTone, 'accent');

    assert.equal(analyst.role, 'ops_inspector');
    assert.equal(analyst.roleLabel, 'Inspector Lead');
    assert.equal(analyst.roleTone, 'info');

    assert.equal(viewer.role, 'rectification_owner');
    assert.deepEqual(viewer.roleLabel, { zh: '整改负责人', en: '整改负责人' });
    assert.equal(viewer.roleTone, 'warning');
  });

  test('strips control characters and rejects invalid roleTone values', () => {
    const provider = createMockIdentityProvider({
      mockUsers: [
        {
          personaId: 'synth-admin',
          role: 'admin\u0000\n',
          roleLabel: '系统\u0007管理员',
          roleTone: 'invalid-tone' as unknown as 'accent',
        },
      ],
    });
    const admin = provider.listSyntheticPersonas!().find((p) => p.personaId === 'synth-admin')!;
    assert.equal(admin.role, 'admin');
    assert.equal(admin.roleLabel, '系统管理员');
    assert.equal(admin.roleTone, undefined);
  });

  test('remains 100% backward compatible when role metadata overrides are omitted', () => {
    const provider = createMockIdentityProvider();
    const personas = provider.listSyntheticPersonas!();
    assert.equal(personas.length, 3);
    for (const persona of personas) {
      assert.equal(persona.role, undefined);
      assert.equal(persona.roleLabel, undefined);
      assert.equal(persona.roleTone, undefined);
    }
  });
});
