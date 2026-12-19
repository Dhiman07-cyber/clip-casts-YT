"""Dedicated AES-256-GCM encryption for YouTube OAuth access and refresh tokens.

Uses ``YOUTUBE_TOKEN_ENCRYPTION_KEY`` exclusively when encrypting new tokens.
Never falls back to JWT secrets, Supabase service keys, or OAuth client secrets.
Legacy ``v1:`` values encrypted with ``APP_SETTINGS_ENCRYPTION_KEY`` can still be
decrypted during reads so previously connected accounts continue to work.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import os
from typing import Optional

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from ..config import Config, get_config
from ..runtime_settings import decrypt_setting_value

YT_TOKEN_KEY_VERSION = "yt_gcm_v1"
_TOKEN_PREFIX = "ytv1:"
_HKDF_INFO = b"clips-cast-yt:youtube-oauth-token:v1"
_HKDF_SALT = b"clips-cast-yt-token-salt-v1"


class TokenEncryptionConfigError(RuntimeError):
    """Raised when YOUTUBE_TOKEN_ENCRYPTION_KEY is missing or too weak."""


def _b64url_encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _b64url_decode(value: str) -> bytes:
    padding = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + padding)


def _derive_key(raw_secret: str) -> bytes:
    secret = (raw_secret or "").strip()
    if len(secret) < 16:
        raise TokenEncryptionConfigError(
            "YOUTUBE_TOKEN_ENCRYPTION_KEY must be set to a dedicated secret of at least 16 characters."
        )

    # Reject obvious reuse of non-encryption secrets if a caller passes one.
    for forbidden_env in (
        "YOUTUBE_GOOGLE_CLIENT_SECRET",
        "YOUTUBE_OAUTH_CLIENT_SECRET",
        "GOOGLE_OAUTH_CLIENT_SECRET",
        "BACKEND_AUTH_SECRET",
        "BETTER_AUTH_SECRET",
        "SUPABASE_SERVICE_ROLE_KEY",
    ):
        other = (os.getenv(forbidden_env) or "").strip()
        if other and secret == other:
            raise TokenEncryptionConfigError(
                f"YOUTUBE_TOKEN_ENCRYPTION_KEY must be a dedicated secret and must not reuse {forbidden_env}."
            )

    # Support 64-char hex or standard base64url 32-byte keys directly, or HKDF for arbitrary passphrases.
    if len(secret) == 64:
        try:
            raw = bytes.fromhex(secret)
            if len(raw) == 32:
                return raw
        except ValueError:
            pass
    try:
        padded = secret + "=" * (-len(secret) % 4)
        decoded = base64.urlsafe_b64decode(padded)
        if len(decoded) == 32:
            return decoded
    except (binascii.Error, ValueError):
        pass

    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=_HKDF_SALT,
        info=_HKDF_INFO,
    )
    return hkdf.derive(secret.encode("utf-8"))


def _get_aesgcm(config: Optional[Config] = None) -> AESGCM:
    cfg = config or get_config()
    secret = getattr(cfg, "youtube_token_encryption_key", None)
    if config is None and not secret:
        secret = os.getenv("YOUTUBE_TOKEN_ENCRYPTION_KEY")
    if not secret:
        raise TokenEncryptionConfigError(
            "YOUTUBE_TOKEN_ENCRYPTION_KEY is required to encrypt YouTube OAuth tokens."
        )
    return AESGCM(_derive_key(secret))


def encrypt_youtube_token(plaintext: str, config: Optional[Config] = None) -> str:
    """Encrypt an OAuth token using AES-256-GCM and YOUTUBE_TOKEN_ENCRYPTION_KEY."""
    if plaintext is None:
        raise ValueError("Cannot encrypt None token")
    nonce = os.urandom(12)
    encrypted = _get_aesgcm(config).encrypt(nonce, plaintext.encode("utf-8"), None)
    ciphertext, tag = encrypted[:-16], encrypted[-16:]
    return _TOKEN_PREFIX + ":".join(
        [_b64url_encode(nonce), _b64url_encode(tag), _b64url_encode(ciphertext)]
    )


def decrypt_youtube_token(encrypted_value: str, config: Optional[Config] = None) -> str:
    """Decrypt a stored YouTube OAuth token (ytv1 AES-256-GCM or legacy v1)."""
    if not encrypted_value:
        raise ValueError("Empty encrypted token")
    if encrypted_value.startswith("v1:"):
        return decrypt_setting_value(encrypted_value)
    if not encrypted_value.startswith(_TOKEN_PREFIX):
        raise ValueError("Unsupported YouTube encrypted token format")
    body = encrypted_value[len(_TOKEN_PREFIX) :]
    parts = body.split(":")
    if len(parts) != 3:
        raise ValueError("Malformed YouTube encrypted token payload")
    nonce = _b64url_decode(parts[0])
    tag = _b64url_decode(parts[1])
    ciphertext = _b64url_decode(parts[2])
    decrypted = _get_aesgcm(config).decrypt(nonce, ciphertext + tag, None)
    return decrypted.decode("utf-8")


def token_fingerprint(token: str) -> str:
    """Short non-reversible hash for diagnostics without exposing secret material."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]
