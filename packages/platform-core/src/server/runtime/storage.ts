import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ControlPlaneReleasePointerAdapter } from '../../control-plane/index.ts';
import {
  createObjectStorageFromConfig,
  ObjectNotFoundError,
  UnsafeStorageKeyError,
  type ObjectStorageAdapter,
} from '../../lake/object-storage.ts';
import {
  assertSafeLakeIdentifier,
  FileReleasePointerStore,
  ManifestIntegrityError,
  verifySliceBytesAgainstManifest,
  type ReleasePointerRecord,
} from '../../lake/release-pointer.ts';
import type {
  CreateStorageRuntimeContext,
  ReadArtifactOutcome,
  StorageRuntime,
} from './types.ts';

const STORAGE_SYNC_PRIORITY = 25;

export function parseReportSliceJsonRows(bytes: Uint8Array): readonly Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
    const rawRows = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as Record<string, unknown>).rows)
        ? ((parsed as Record<string, unknown>).rows as unknown[])
        : [];
    return rawRows.filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

/**
 * L1 Storage runtime module: manages `FileReleasePointerStore`, `ObjectStorageAdapter`,
 * `ControlPlaneReleasePointerAdapter`, release pointer resolution/caching, manifest
 * integrity verification, and safe local/object lake artifact reads.
 */
export function createStorageRuntime(ctx: CreateStorageRuntimeContext): StorageRuntime {
  const { domainId, lakeRoot, objectStorageConfig, controlPlaneStore } = ctx;

  const filePointerStore = new FileReleasePointerStore(lakeRoot);
  const objectStorage: ObjectStorageAdapter | undefined =
    ctx.objectStorage ??
    (objectStorageConfig.driver !== 'local' || objectStorageConfig.prefix.length > 0
      ? createObjectStorageFromConfig(objectStorageConfig, { lakeRoot })
      : undefined);
  const pointerAdapter = new ControlPlaneReleasePointerAdapter(
    filePointerStore,
    controlPlaneStore,
    objectStorage ? { objectStorage } : {},
  );

  // Closure-private active-version state — never exposed by mutable reference.
  let resolvedActivePointerIsSynthetic = true;
  let cachedActivePointer: ReleasePointerRecord | null = null;

  async function readActivePointer(): Promise<ReleasePointerRecord | null> {
    const pointer = await pointerAdapter.readPointerAsync(domainId);
    resolvedActivePointerIsSynthetic = pointer?.isSynthetic ?? true;
    cachedActivePointer = pointer ? { ...pointer } : null;
    return pointer;
  }

  function getCachedActivePointer(): ReleasePointerRecord | null {
    return cachedActivePointer ? { ...cachedActivePointer } : null;
  }

  function invalidateActivePointerCache(): void {
    cachedActivePointer = null;
  }

  function getResolvedActivePointerIsSynthetic(): boolean {
    return resolvedActivePointerIsSynthetic;
  }

  function setResolvedActivePointerIsSynthetic(val: boolean): void {
    resolvedActivePointerIsSynthetic = val;
  }

  async function verifyObjectStorageSliceAgainstManifest(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
    objectBytes: Uint8Array,
  ): Promise<void> {
    const targetManifest = await pointerAdapter.readManifestForVersionAsync(
      reqDomainId,
      reqDataVersion,
    );
    verifySliceBytesAgainstManifest({
      domainId: reqDomainId,
      dataVersion: reqDataVersion,
      manifest: targetManifest,
      artifactRelPath,
      bytes: objectBytes,
    });
  }

  async function readLakeArtifactBytesIfExists(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
  ): Promise<ReadArtifactOutcome> {
    if (reqDataVersion === 'uninitialized') {
      return { ok: true, found: false };
    }
    if (objectStorage) {
      try {
        const objectBytes = await pointerAdapter.readSliceObjectAsync(
          reqDomainId,
          reqDataVersion,
          artifactRelPath,
        );
        await verifyObjectStorageSliceAgainstManifest(
          reqDomainId,
          reqDataVersion,
          artifactRelPath,
          objectBytes,
        );
        return { ok: true, found: true, bytes: objectBytes };
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          return { ok: true, found: false };
        }
        if (error instanceof ManifestIntegrityError) {
          return {
            ok: false,
            statusCode: 503,
            code: 'MANIFEST_INTEGRITY_ERROR',
            reason: 'slice_integrity_mismatch',
            message: error.message,
          };
        }
        if (error instanceof UnsafeStorageKeyError) {
          return {
            ok: false,
            statusCode: 403,
            code: 'FORBIDDEN',
            reason: 'unsafe_storage_key',
            message: 'Unsafe slice storage key rejected',
          };
        }
        return {
          ok: false,
          statusCode: 503,
          code: 'OBJECT_STORAGE_UNAVAILABLE',
          reason: 'object_storage_error',
          message: 'Object storage failed to fetch slice artifact',
        };
      }
    }

    try {
      assertSafeLakeIdentifier(reqDataVersion, 'dataVersion');
    } catch {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        reason: 'unsafe_storage_key',
        message: 'Unsafe slice dataVersion rejected',
      };
    }

    const rawVersionDir = join(lakeRoot, domainId, 'lake', `v=${reqDataVersion}`);
    if (!existsSync(rawVersionDir)) {
      return { ok: true, found: false };
    }

    let versionDirStat;
    try {
      versionDirStat = lstatSync(rawVersionDir);
    } catch {
      return { ok: true, found: false };
    }
    if (versionDirStat.isSymbolicLink() || !versionDirStat.isDirectory()) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        reason: 'version_dir_symlink_rejected',
        message: 'Symlink slice directory rejected',
      };
    }

    const baseDir = realpathSync(rawVersionDir);
    const artifactParts = artifactRelPath.split('/');
    let curPath = baseDir;
    for (let idx = 0; idx < artifactParts.length; idx += 1) {
      curPath = join(curPath, artifactParts[idx]!);
      let entryStat;
      try {
        entryStat = lstatSync(curPath);
      } catch {
        return { ok: true, found: false };
      }
      if (entryStat.isSymbolicLink()) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          reason: 'symlink_rejected',
          message: 'Symlink slice path rejected',
        };
      }
      if (idx === artifactParts.length - 1 && !entryStat.isFile()) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          reason: 'not_a_regular_file',
          message: 'Slice artifact must be a regular file',
        };
      }
    }

    const resolvedTarget = realpathSync(curPath);
    if (!resolvedTarget.startsWith(baseDir + sep)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        reason: 'realpath_escape_rejected',
        message: 'Slice path escapes version directory',
      };
    }

    const fileBytes = await readFile(resolvedTarget);
    return { ok: true, found: true, bytes: fileBytes };
  }

  if (ctx.syncCoordinator) {
    ctx.syncCoordinator.registerParticipant({
      id: 'storage-pointer',
      priority: STORAGE_SYNC_PRIORITY,
      onHydrate: async () => {
        await pointerAdapter.hydrate(domainId);
        await readActivePointer();
      },
      onInvalidateCache: () => {
        invalidateActivePointerCache();
      },
    });
  }

  return {
    filePointerStore,
    objectStorage,
    pointerAdapter,
    readActivePointer,
    getCachedActivePointer,
    invalidateActivePointerCache,
    getResolvedActivePointerIsSynthetic,
    setResolvedActivePointerIsSynthetic,
    verifyObjectStorageSliceAgainstManifest,
    readLakeArtifactBytesIfExists,
    parseReportSliceJsonRows,
  };
}
