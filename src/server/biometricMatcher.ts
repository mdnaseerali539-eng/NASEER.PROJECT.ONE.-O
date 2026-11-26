import { and, eq, ne } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { biometricTemplates } from '../db/schema.ts';
import {
  averageAndNormalizeDescriptors,
  computeCosineSimilarity,
  computeFaceDistance,
  CURRENT_BIOMETRIC_ALGORITHM,
  decryptBiometricTemplate,
  verifyLiveFaceDescriptors,
} from './crypto.ts';
import { ensureHydratedFromFirestore } from './firestoreRestSync.ts';

export interface UniqueEmbeddingCheckResult {
  unique: boolean;
  closestOtherDistance: number | null;
  collidingStudentId: string | null;
}

/**
 * Ensures a student's newly enrolled face embedding does not collide with
 * another student's active enrolled embedding in the database.
 */
export async function assertUniqueFaceEmbeddingForStudent(params: {
  studentId: string;
  candidateDescriptors: number[][];
  threshold: number;
}): Promise<UniqueEmbeddingCheckResult> {
  await ensureHydratedFromFirestore();
  const normalizedSamples = params.candidateDescriptors.map((d) =>
    averageAndNormalizeDescriptors([d])
  );
  const candidateCentroid = averageAndNormalizeDescriptors(normalizedSamples);
  const collisionLimit = Math.max(params.threshold + 0.04, 0.34);

  const otherTemplates = await db
    .select({
      studentId: biometricTemplates.studentId,
      encryptedDescriptor: biometricTemplates.encryptedDescriptor,
      iv: biometricTemplates.iv,
      authTag: biometricTemplates.authTag,
    })
    .from(biometricTemplates)
    .where(
      and(
        ne(biometricTemplates.studentId, params.studentId),
        eq(biometricTemplates.isActive, true),
        eq(biometricTemplates.algorithm, CURRENT_BIOMETRIC_ALGORITHM)
      )
    );

  let closestOtherDistance: number | null = null;
  let collidingStudentId: string | null = null;

  for (const row of otherTemplates) {
    try {
      const other = decryptBiometricTemplate(row.encryptedDescriptor, row.iv, row.authTag);
      const centroidDist = computeFaceDistance(candidateCentroid, other.centroid);
      const sampleDist =
        other.samples.length > 0
          ? Math.min(
              ...other.samples.map((s) => computeFaceDistance(candidateCentroid, s))
            )
          : centroidDist;
      const effectiveDist = Math.min(centroidDist, sampleDist);

      if (closestOtherDistance === null || effectiveDist < closestOtherDistance) {
        closestOtherDistance = effectiveDist;
      }

      if (effectiveDist <= collisionLimit) {
        collidingStudentId = row.studentId;
        break;
      }
    } catch {
      // Ignore unreadable/legacy rows so one bad record cannot block enrollment
    }
  }

  return {
    unique: collidingStudentId === null,
    closestOtherDistance,
    collidingStudentId,
  };
}

export interface AuthenticatedEmbeddingVerificationResult {
  matched: boolean;
  distance: number;
  maxFrameDistance: number;
  confidence: number;
  cosineSimilarity: number;
  inconsistentFrames: boolean;
  ambiguousIdentity: boolean;
}

/**
 * Compares live camera feature vectors against the authenticated user's enrolled
 * embedding stored in the database and verifies no other enrolled student is a
 * closer identity match.
 */
export async function verifyAuthenticatedUserFaceEmbedding(params: {
  studentId: string;
  enrolledCentroid: number[];
  enrolledSamples: number[][];
  liveDescriptors: number[][];
  threshold: number;
}): Promise<AuthenticatedEmbeddingVerificationResult> {
  await ensureHydratedFromFirestore();
  const baseResult = verifyLiveFaceDescriptors({
    enrolledVector: params.enrolledCentroid,
    enrolledSamples: params.enrolledSamples,
    liveDescriptors: params.liveDescriptors,
    threshold: params.threshold,
  });

  const avgLive = averageAndNormalizeDescriptors(
    params.liveDescriptors.map((d) => averageAndNormalizeDescriptors([d]))
  );
  const cosineSimilarity =
    Math.round(computeCosineSimilarity(avgLive, params.enrolledCentroid) * 1000) / 1000;

  if (!baseResult.matched) {
    return {
      ...baseResult,
      cosineSimilarity,
      ambiguousIdentity: false,
    };
  }

  // Cross-identity exclusivity check: ensure the live vector does not match a different student closer
  const otherTemplates = await db
    .select({
      studentId: biometricTemplates.studentId,
      encryptedDescriptor: biometricTemplates.encryptedDescriptor,
      iv: biometricTemplates.iv,
      authTag: biometricTemplates.authTag,
    })
    .from(biometricTemplates)
    .where(
      and(
        ne(biometricTemplates.studentId, params.studentId),
        eq(biometricTemplates.isActive, true),
        eq(biometricTemplates.algorithm, CURRENT_BIOMETRIC_ALGORITHM)
      )
    );

  for (const row of otherTemplates) {
    try {
      const other = decryptBiometricTemplate(row.encryptedDescriptor, row.iv, row.authTag);
      const otherDist = computeFaceDistance(avgLive, other.centroid);
      if (otherDist <= params.threshold && otherDist + 0.02 < baseResult.distance) {
        return {
          ...baseResult,
          matched: false,
          cosineSimilarity,
          ambiguousIdentity: true,
        };
      }
    } catch {
      // Skip unreadable rows
    }
  }

  return {
    ...baseResult,
    cosineSimilarity,
    ambiguousIdentity: false,
  };
}
