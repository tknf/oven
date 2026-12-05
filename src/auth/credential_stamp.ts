/**
 * Internal helpers for credential-stamp hashing, default session key derivation,
 * and constant-time comparison shared by `Guard`, `RememberToken`, and `actingAs`.
 * Not re-exported from `@tknf/oven/auth`.
 */
import { constantTimeEqual } from "../support/constant_time.js";
import { hashValidator } from "./selector_validator.js";

const textEncoder = new TextEncoder();

/** Derives the default session key used by `Guard` to persist a credential stamp for `identityKey`. */
export const defaultStampKey = (identityKey: string): string => `__oven_stamp__:${identityKey}`;

/** Hashes a raw credential stamp with SHA-256 (Base64URL) so plaintext stamps are never persisted. */
export const deriveCredentialStamp = async (rawStamp: string): Promise<string> =>
	hashValidator(rawStamp);

/** Compares two UTF-8 strings in constant time (returning `false` immediately if byte lengths differ). */
export const constantTimeStringEqual = (left: string, right: string): boolean => {
	const leftBytes = textEncoder.encode(left);
	const rightBytes = textEncoder.encode(right);
	if (leftBytes.length !== rightBytes.length) return false;
	return constantTimeEqual(leftBytes, rightBytes);
};
