import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
  deriveEdgeSigningKey,
  MAX_EDGE_SIGNATURE_TTL_SECONDS,
  resolveAuthConfigFromEnv,
  signEdgeSliceUrl,
  verifyEdgeSliceSignature,
} from '../src/index.ts';

const TEST_SESSION_SECRET = 'test-session-secret-with-at-least-32-bytes!';
const TEST_EDGE_SECRET = 'explicit-edge-secret-with-at-least-32-bytes!!';

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('@local-bi/platform-core Edge Slice Signatures', () => {
  test('resolveAuthConfigFromEnv validates EDGE_SIGNATURE_TTL_SECONDS (<=900) and AUTH_EDGE_SIGNING_SECRET (>=32 bytes)', () => {
    const defaults = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
    });
    assert.equal(defaults.edgeSignatureTtlSeconds, DEFAULT_EDGE_SIGNATURE_TTL_SECONDS);
    assert.equal(defaults.edgeSigningSecret.length, 32);
    assert.notDeepEqual(
      defaults.edgeSigningSecret,
      Buffer.from(TEST_SESSION_SECRET, 'utf8').subarray(0, 32),
    );

    const custom = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
      EDGE_SIGNATURE_TTL_SECONDS: '900',
      AUTH_EDGE_SIGNING_SECRET: TEST_EDGE_SECRET,
    });
    assert.equal(custom.edgeSignatureTtlSeconds, 900);
    assert.deepEqual(custom.edgeSigningSecret, Buffer.from(TEST_EDGE_SECRET, 'utf8'));

    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
          EDGE_SIGNATURE_TTL_SECONDS: '901',
        }),
      /<= 900/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
          EDGE_SIGNATURE_TTL_SECONDS: '0',
        }),
      /positive integer/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
          EDGE_SIGNATURE_TTL_SECONDS: '12.5',
        }),
      /positive integer/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
          AUTH_EDGE_SIGNING_SECRET: 'too-short',
        }),
      /at least 32 bytes/,
    );
  });

  test('signEdgeSliceUrl and verifyEdgeSliceSignature enforce tuple binding, epoch, TTL bounds, and kill-switch preemption', () => {
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);
    const nowSec = 1_800_000_000;
    const signed = signEdgeSliceUrl({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      securityEpoch: 3,
      permHash: 'ph-abc123',
      ttlSeconds: 300,
      signingKey: key,
      nowSec,
    });

    assert.equal(signed.expiresAtSec, nowSec + 300);
    assert.equal(signed.expiresAt, new Date((nowSec + 300) * 1000).toISOString());

    const parsed = new URL(signed.url, 'http://localhost');
    assert.equal(parsed.pathname, '/slices/sample-domain/2026-12-10-01/slices/monthly_cube.parquet');

    const expectedCanonical = `v1\nsample-domain\n2026-12-10-01\nslices/monthly_cube.parquet\n3\n${nowSec + 300}\nph-abc123`;
    const expectedSig = createHmac('sha256', Buffer.from(TEST_EDGE_SECRET, 'utf8'))
      .update(expectedCanonical, 'utf8')
      .digest('base64url');
    assert.equal(parsed.searchParams.get('sig'), expectedSig);

    const valid = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: parsed.searchParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 299,
    });
    assert.deepEqual(valid, {
      ok: true,
      ep: 3,
      exp: nowSec + 300,
      permHash: 'ph-abc123',
    });

    const killBlocked = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: parsed.searchParams,
      currentSecurityEpoch: 3,
      killSwitchActive: true,
      signingKey: key,
      nowSec: nowSec + 10,
    });
    assert.equal(killBlocked.ok, false);
    if (!killBlocked.ok) {
      assert.equal(killBlocked.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(killBlocked.action, 'PURGE_LOCAL_CACHE');
    }

    const epochMismatch = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: parsed.searchParams,
      currentSecurityEpoch: 4,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 10,
    });
    assert.equal(epochMismatch.ok, false);
    if (!epochMismatch.ok) {
      assert.equal(epochMismatch.code, 'SESSION_REVOKED');
      assert.equal(epochMismatch.action, 'PURGE_LOCAL_CACHE');
    }

    const expired = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: parsed.searchParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 300,
    });
    assert.equal(expired.ok, false);
    if (!expired.ok) {
      assert.equal(expired.code, 'EDGE_SIGNATURE_EXPIRED');
    }

    for (const [field, override] of [
      ['domainId', 'other-domain'],
      ['dataVersion', '2026-12-10-02'],
      ['artifactPath', 'slices/other.parquet'],
    ] as const) {
      const bad = verifyEdgeSliceSignature({
        domainId: field === 'domainId' ? override : 'sample-domain',
        dataVersion: field === 'dataVersion' ? override : '2026-12-10-01',
        artifactPath: field === 'artifactPath' ? override : 'slices/monthly_cube.parquet',
        searchParams: parsed.searchParams,
        currentSecurityEpoch: 3,
        killSwitchActive: false,
        signingKey: key,
        nowSec: nowSec + 10,
      });
      assert.equal(bad.ok, false);
      if (!bad.ok) {
        assert.equal(bad.code, 'EDGE_SIGNATURE_INVALID');
      }
    }

    const forgedExp = nowSec + MAX_EDGE_SIGNATURE_TTL_SECONDS + 1;
    const forgedSig = createHmac('sha256', key)
      .update(
        `v1\nsample-domain\n2026-12-10-01\nslices/monthly_cube.parquet\n3\n${forgedExp}\nph-abc123`,
        'utf8',
      )
      .digest('base64url');
    const excessiveParams = new URLSearchParams({
      exp: String(forgedExp),
      ep: '3',
      ph: 'ph-abc123',
      sig: forgedSig,
    });
    const excessive = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: excessiveParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec,
    });
    assert.equal(excessive.ok, false);
    if (!excessive.ok) {
      assert.equal(excessive.code, 'EDGE_SIGNATURE_EXPIRED');
    }

    assert.throws(
      () =>
        signEdgeSliceUrl({
          domainId: 'sample-domain',
          dataVersion: '2026-12-10-01',
          artifactPath: 'slices/a.parquet\n1',
          securityEpoch: 3,
          permHash: 'ph-abc123',
          ttlSeconds: 300,
          signingKey: key,
          nowSec,
        }),
      /Invalid artifactPath/,
    );
    assert.throws(
      () =>
        signEdgeSliceUrl({
          domainId: 'sample-domain',
          dataVersion: '2026-12-10-01',
          artifactPath: 'slices/a.parquet',
          securityEpoch: 3,
          permHash: 'ph\r\nforged',
          ttlSeconds: 300,
          signingKey: key,
          nowSec,
        }),
      /permHash/,
    );

    const dupParams = new URLSearchParams(parsed.searchParams);
    dupParams.append('ep', '999');
    const dupRes = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: dupParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 10,
    });
    assert.equal(dupRes.ok, false);
    if (!dupRes.ok) {
      assert.equal(dupRes.code, 'EDGE_SIGNATURE_INVALID');
    }

    const leadingZeroParams = new URLSearchParams(parsed.searchParams);
    leadingZeroParams.set('ep', '03');
    const lzRes = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet',
      searchParams: leadingZeroParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 10,
    });
    assert.equal(lzRes.ok, false);
    if (!lzRes.ok) {
      assert.equal(lzRes.code, 'EDGE_SIGNATURE_INVALID');
    }

    const ctrlRes = verifyEdgeSliceSignature({
      domainId: 'sample-domain',
      dataVersion: '2026-12-10-01',
      artifactPath: 'slices/monthly_cube.parquet\n1',
      searchParams: parsed.searchParams,
      currentSecurityEpoch: 3,
      killSwitchActive: false,
      signingKey: key,
      nowSec: nowSec + 10,
    });
    assert.equal(ctrlRes.ok, false);
    if (!ctrlRes.ok) {
      assert.equal(ctrlRes.code, 'EDGE_SIGNATURE_INVALID');
    }
  });

  test('Invariant 3 property test (seed 0x51a7e005): edge signature validity matches exact tuple, epoch, TTL <= 900, and !killSwitchActive across 350 adversarial trials', () => {
    const rng = createSeededRng(0x51a7e005);
    const keyA = deriveEdgeSigningKey(TEST_SESSION_SECRET);
    const keyB = deriveEdgeSigningKey('alternative-session-secret-with-32-plus-bytes!');

    for (let trial = 0; trial < 350; trial += 1) {
      const baseSec = 1_800_000_000 + Math.floor(rng() * 100_000);
      const ttl = 1 + Math.floor(rng() * MAX_EDGE_SIGNATURE_TTL_SECONDS);
      const signedEpoch = 1 + Math.floor(rng() * 5);
      const domainId = `dom-${trial % 3}`;
      const dataVersion = `2026-12-${String(10 + (trial % 5))}-01`;
      const artifactPath = `slices/slice_${trial % 4}.parquet`;
      const permHash = `ph_${trial}`;

      const signed = signEdgeSliceUrl({
        domainId,
        dataVersion,
        artifactPath,
        securityEpoch: signedEpoch,
        permHash,
        ttlSeconds: ttl,
        signingKey: keyA,
        nowSec: baseSec,
      });

      const url = new URL(signed.url, 'http://localhost');
      const params = new URLSearchParams(url.searchParams);

      const mutation = Math.floor(rng() * 14);
      let verifyDomain = domainId;
      let verifyVersion = dataVersion;
      let verifyArtifact = artifactPath;
      let verifyKey = keyA;
      let currentEpoch = signedEpoch;
      let killSwitchActive = false;
      let verifyNowSec = baseSec + Math.floor(rng() * ttl);
      let effectiveExp = signed.expiresAtSec;
      let malformed = false;
      let sigMatches = true;

      if (mutation === 1) {
        verifyDomain = 'dom-other';
        sigMatches = false;
      } else if (mutation === 2) {
        verifyVersion = '2026-12-99-01';
        sigMatches = false;
      } else if (mutation === 3) {
        verifyArtifact = 'slices/tampered.parquet';
        sigMatches = false;
      } else if (mutation === 4) {
        params.set('ph', `${permHash}-mutated`);
        sigMatches = false;
      } else if (mutation === 5) {
        verifyKey = keyB;
        sigMatches = false;
      } else if (mutation === 6) {
        currentEpoch = signedEpoch + 1;
      } else if (mutation === 7) {
        killSwitchActive = true;
      } else if (mutation === 8) {
        effectiveExp = baseSec + 901 + Math.floor(rng() * 600);
        const excessiveSig = createHmac('sha256', keyA)
          .update(
            `v1\n${domainId}\n${dataVersion}\n${artifactPath}\n${signedEpoch}\n${effectiveExp}\n${permHash}`,
            'utf8',
          )
          .digest('base64url');
        params.set('exp', String(effectiveExp));
        params.set('sig', excessiveSig);
        verifyNowSec = baseSec;
      } else if (mutation === 9) {
        currentEpoch = Math.max(1, signedEpoch - 1);
        if (currentEpoch === signedEpoch) {
          currentEpoch = signedEpoch + 2;
        }
      } else if (mutation === 10) {
        params.append('ep', String(signedEpoch + 1));
        malformed = true;
      } else if (mutation === 11) {
        const sub = trial % 3;
        if (sub === 0) {
          params.set('ep', `0${signedEpoch}`);
        } else if (sub === 1) {
          params.set('exp', '-5');
        } else {
          params.set('exp', '1.5');
        }
        malformed = true;
      } else if (mutation === 12) {
        const rawSig = params.get('sig')!;
        const lastChar = rawSig.at(-1)!;
        const altChar = lastChar === 'A' ? 'B' : 'A';
        params.set('sig', rawSig.slice(0, -1) + altChar);
        sigMatches = false;
      } else if (mutation === 13) {
        if (trial % 2 === 0) {
          verifyArtifact = `${artifactPath}\n1`;
        } else {
          params.set('ph', `${permHash}\r\ninjected`);
        }
        malformed = true;
      }

      if (mutation !== 8 && rng() < 0.2) {
        verifyNowSec = baseSec + ttl + Math.floor(rng() * 60);
      }

      const result = verifyEdgeSliceSignature({
        domainId: verifyDomain,
        dataVersion: verifyVersion,
        artifactPath: verifyArtifact,
        searchParams: params,
        currentSecurityEpoch: currentEpoch,
        killSwitchActive,
        signingKey: verifyKey,
        nowSec: verifyNowSec,
      });

      const ttlValid = effectiveExp - verifyNowSec > 0 && effectiveExp - verifyNowSec <= 900;
      const epochValid = signedEpoch === currentEpoch;
      const expectedOk = !killSwitchActive && !malformed && sigMatches && epochValid && ttlValid;

      assert.equal(
        result.ok,
        expectedOk,
        `Trial ${trial} mismatch (mutation=${mutation}, malformed=${malformed}, sigMatches=${sigMatches}, epochValid=${epochValid}, ttlValid=${ttlValid}, killSwitch=${killSwitchActive})`,
      );
      if (!result.ok) {
        if (killSwitchActive) {
          assert.equal(result.code, 'KILL_SWITCH_ACTIVE');
        } else if (malformed || !sigMatches) {
          assert.equal(result.code, 'EDGE_SIGNATURE_INVALID');
        } else if (!epochValid) {
          assert.equal(result.code, 'SESSION_REVOKED');
        } else {
          assert.equal(result.code, 'EDGE_SIGNATURE_EXPIRED');
        }
      }
    }
  });
});
