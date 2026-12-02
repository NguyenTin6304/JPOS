import type { User } from "firebase/auth";
import { FirebaseError } from "firebase/app";
import type { AuthSessionData } from "@/lib/types/user";
import type { PosDeviceCredential } from "@/lib/types/deviceEnrollment";
import { withDeviceAuth } from "@/lib/services/deviceEnrollmentService";
import { posCallable } from "@/lib/firebase/posCallable";

interface ResolveLoginIdentifierRequest {
  identifier: string;
}

interface ResolveLoginIdentifierResponse {
  email: string;
}

export class AuthServiceError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "invalid-credential"
      | "invalid-session"
      | "no-access"
      | "no-warehouse"
      | "network",
  ) {
    super(message);
    this.name = "AuthServiceError";
  }
}

function isFunctionsError(error: unknown, codes: string[]): boolean {
  return error instanceof FirebaseError && codes.includes(error.code);
}

/** Resolve email, username, or employee phone through the POS-owned function. */
export async function resolveLoginEmail(identifier: string): Promise<string> {
  const resolveIdentifier = posCallable<
    ResolveLoginIdentifierRequest,
    ResolveLoginIdentifierResponse
  >("resolvePosLoginIdentifier");

  try {
    const result = await resolveIdentifier(
      await withDeviceAuth({ identifier: identifier.trim() }),
    );
    if (!result.data.email) {
      throw new AuthServiceError(
        "Thông tin đăng nhập không chính xác.",
        "invalid-credential",
      );
    }
    return result.data.email;
  } catch (error: unknown) {
    if (error instanceof AuthServiceError) throw error;
    if (
      isFunctionsError(error, [
        "functions/not-found",
        "functions/invalid-argument",
      ])
    ) {
      throw new AuthServiceError(
        "Thông tin đăng nhập không chính xác.",
        "invalid-credential",
      );
    }
    throw new AuthServiceError(
      "Không thể kết nối dịch vụ đăng nhập POS. Vui lòng kiểm tra kết nối mạng.",
      "network",
    );
  }
}

/** Load the authoritative shared user, roles, and permissions from POS Functions. */
export async function createPosAuthSession(
  firebaseUser: User,
): Promise<AuthSessionData> {
  const getSession = posCallable<
    { device_auth: PosDeviceCredential },
    AuthSessionData
  >(
    "getPosAuthSession",
  );

  try {
    // Ensure the callable request carries a current Firebase ID token.
    await firebaseUser.getIdToken();
    const result = await getSession(await withDeviceAuth({}));
    return result.data;
  } catch (error: unknown) {
    if (
      isFunctionsError(error, [
        "functions/unauthenticated",
        "functions/permission-denied",
        "functions/not-found",
        "functions/failed-precondition",
      ])
    ) {
      throw new AuthServiceError(
        error instanceof Error
          ? error.message
          : "Phiên đăng nhập không hợp lệ hoặc tài khoản đã bị khóa.",
        "invalid-session",
      );
    }
    throw new AuthServiceError(
      "Không thể xác minh phiên đăng nhập với dịch vụ POS.",
      "network",
    );
  }
}
