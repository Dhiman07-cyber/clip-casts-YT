"""
YouTube Shorts publishing via the YouTube Data API v3.

OAuth: Google OAuth 2.0 (offline access so we receive a refresh token).
Upload: resumable upload to ``videos.insert``.
Metrics: ``videos.list?part=statistics``, up to 50 videos per call.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlencode

import requests

from ..config import Config, get_config
from .base import (
    DEFAULT_HTTP_TIMEOUT,
    AccountProfile,
    OAuthTokens,
    PostMetrics,
    PublishRequest,
    PublishResult,
    SocialProvider,
    SocialProviderError,
    ambiguous_outcome,
    build_caption,
)

logger = logging.getLogger(__name__)

AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"
API_BASE = "https://www.googleapis.com/youtube/v3"
UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos"
CAPTIONS_UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/captions"

BASE_SCOPES = (
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
    "https://www.googleapis.com/auth/yt-analytics.readonly",
)
ANALYTICS_SCOPE = "https://www.googleapis.com/auth/yt-analytics.readonly"
CAPTION_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl"
CAPTION_CAPABLE_SCOPES = frozenset(
    {
        CAPTION_SCOPE,
        "https://www.googleapis.com/auth/youtubepartner",
    }
)
SCOPES = (
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
    "https://www.googleapis.com/auth/youtube.force-ssl",
    "https://www.googleapis.com/auth/yt-analytics.readonly",
)


def parse_scope_list(scopes: Optional[str]) -> List[str]:
    """Parse space-separated OAuth scopes without leaking secrets."""
    if not scopes:
        return []
    return [item.strip() for item in str(scopes).split() if item.strip()]


def has_caption_scope(scopes: Optional[str]) -> bool:
    """Return True when granted OAuth scopes authorize the YouTube Captions API."""
    return bool(set(parse_scope_list(scopes)) & CAPTION_CAPABLE_SCOPES)


def has_analytics_scope(scopes: Optional[str]) -> bool:
    """Return True when granted OAuth scopes authorize the YouTube Analytics API."""
    granted = set(parse_scope_list(scopes))
    return ANALYTICS_SCOPE in granted or "https://www.googleapis.com/auth/youtubepartner" in granted

# Standard assignable YouTube Data API v3 categories used as fallback when no
# OAuth token or API key is available yet so users can pick categories upfront.
FALLBACK_YOUTUBE_CATEGORIES: Tuple[Dict[str, Any], ...] = (
    {"id": "2", "title": "Autos & Vehicles", "assignable": True},
    {"id": "23", "title": "Comedy", "assignable": True},
    {"id": "27", "title": "Education", "assignable": True},
    {"id": "24", "title": "Entertainment", "assignable": True},
    {"id": "1", "title": "Film & Animation", "assignable": True},
    {"id": "20", "title": "Gaming", "assignable": True},
    {"id": "26", "title": "Howto & Style", "assignable": True},
    {"id": "10", "title": "Music", "assignable": True},
    {"id": "25", "title": "News & Politics", "assignable": True},
    {"id": "29", "title": "Nonprofits & Activism", "assignable": True},
    {"id": "22", "title": "People & Blogs", "assignable": True},
    {"id": "15", "title": "Pets & Animals", "assignable": True},
    {"id": "28", "title": "Science & Technology", "assignable": True},
    {"id": "17", "title": "Sports", "assignable": True},
    {"id": "19", "title": "Travel & Events", "assignable": True},
)

PRIVACY_MAP = {
    "public": "public",
    "unlisted": "unlisted",
    "private": "private",
}

TITLE_MAX_LENGTH = 100
DESCRIPTION_MAX_LENGTH = 5000
TAGS_MAX_COUNT = 30
TAGS_MAX_TOTAL_CHARS = 480
RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024  # 8 MiB (multiple of Google's 256 KiB requirement)
# videos.list accepts this many ids per call, for the same quota cost as one.
VIDEOS_PER_REQUEST = 50
# Error reasons that mean the project's daily quota is spent (not a per-user rate limit).
QUOTA_REASONS = frozenset({"quotaExceeded", "dailyLimitExceeded"})
_RANGE_RE = re.compile(r"bytes=0-(\d+)")
_BCP47_RE = re.compile(r"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$")
SUBTITLE_MAX_BYTES = 2 * 1024 * 1024  # 2 MiB text cap for stored SRT/VTT tracks


def validate_bcp47_language(language: Optional[str]) -> Optional[str]:
    """Normalize and validate an optional BCP-47 language tag (e.g. 'en', 'hi', 'en-US')."""
    clean = (language or "").strip()
    if not clean:
        return None
    if not _BCP47_RE.match(clean):
        raise ValueError(
            "Language code must be a valid BCP-47 tag such as 'en', 'hi', or 'es'."
        )
    parts = clean.split("-")
    parts[0] = parts[0].lower()
    return "-".join(parts)


def build_srt_from_transcript(text: str, duration_seconds: float) -> str:
    """Create a valid timed UTF-8 SRT subtitle track from plain transcript text."""
    clean = " ".join((text or "").split()).strip()
    if not clean:
        return ""
    total = max(1.0, float(duration_seconds or 15.0))
    words = clean.split(" ")
    chunk_size = 8
    chunks = [" ".join(words[i : i + chunk_size]) for i in range(0, len(words), chunk_size)]
    step = total / max(1, len(chunks))

    def _fmt(sec: float) -> str:
        ms_total = max(0, int(round(sec * 1000)))
        hrs = ms_total // 3_600_000
        rem = ms_total % 3_600_000
        mins = rem // 60_000
        rem %= 60_000
        secs = rem // 1000
        ms = rem % 1000
        return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"

    lines: List[str] = []
    for idx, chunk in enumerate(chunks, start=1):
        start_s = (idx - 1) * step
        end_s = min(total, idx * step)
        if end_s <= start_s:
            end_s = start_s + 0.5
        lines.append(f"{idx}\n{_fmt(start_s)} --> {_fmt(end_s)}\n{chunk}\n")
    return "\n".join(lines).strip() + "\n"


def validate_youtube_metadata(
    *,
    title: str,
    description: str = "",
    tags: Optional[List[str]] = None,
    category_id: Optional[str] = None,
    language: Optional[str] = None,
    privacy_status: str = "private",
    publish_at: Optional[datetime] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Validate and normalize YouTube video metadata against Data API v3 constraints."""
    clean_title = (title or "").strip()
    if not clean_title:
        raise ValueError("YouTube video title is required.")
    if len(clean_title) > TITLE_MAX_LENGTH:
        raise ValueError(f"YouTube title cannot exceed {TITLE_MAX_LENGTH} characters.")
    if "<" in clean_title or ">" in clean_title:
        raise ValueError("YouTube title cannot contain '<' or '>' characters.")

    clean_description = (description or "").strip()
    if len(clean_description) > DESCRIPTION_MAX_LENGTH:
        raise ValueError(
            f"YouTube description cannot exceed {DESCRIPTION_MAX_LENGTH} characters."
        )

    cleaned_tags: List[str] = []
    seen = set()
    total_chars = 0
    for raw_tag in tags or []:
        tag = str(raw_tag or "").strip().lstrip("#")
        if not tag:
            continue
        key = tag.lower()
        if key in seen:
            continue
        # YouTube counts quotes around multi-word tags toward the 500-char tag budget.
        added_len = len(tag) + (2 if " " in tag else 0) + (1 if cleaned_tags else 0)
        if len(cleaned_tags) >= TAGS_MAX_COUNT or total_chars + added_len > TAGS_MAX_TOTAL_CHARS:
            break
        seen.add(key)
        cleaned_tags.append(tag)
        total_chars += added_len

    privacy = PRIVACY_MAP.get((privacy_status or "private").strip().lower())
    if not privacy:
        raise ValueError("privacy_status must be private, unlisted, or public.")

    publish_at_iso: Optional[str] = None
    if publish_at is not None:
        if publish_at.tzinfo is None:
            raise ValueError("Scheduled publish_at timestamp must be timezone-aware.")
        ref_now = now or datetime.now(timezone.utc)
        if publish_at <= ref_now:
            raise ValueError("Scheduled publish_at timestamp cannot be in the past.")
        if privacy != "private":
            raise ValueError(
                "YouTube requires scheduled videos (status.publishAt) to have privacyStatus='private'."
            )
        publish_at_iso = publish_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    clean_cat = (category_id or "").strip() or None
    clean_lang = validate_bcp47_language(language)
    return {
        "title": clean_title,
        "description": clean_description,
        "tags": cleaned_tags,
        "category_id": clean_cat,
        "language": clean_lang,
        "privacy_status": privacy,
        "publish_at_iso": publish_at_iso,
    }


class YouTubeProvider(SocialProvider):
    name = "youtube"
    display_name = "YouTube Shorts"

    def __init__(self, config: Optional[Config] = None, session=None):
        super().__init__(session)
        self.config = config or get_config()

    @property
    def is_configured(self) -> bool:
        return bool(
            self.config.youtube_oauth_client_id and self.config.youtube_oauth_client_secret
        )

    @property
    def uses_pkce(self) -> bool:
        return True

    # -- OAuth ----------------------------------------------------------
    def build_authorize_url(
        self,
        *,
        state: str,
        redirect_uri: str,
        code_challenge: Optional[str] = None,
        select_account: bool = True,
        include_caption_scope: bool = False,
    ) -> str:
        requested_scopes = (
            BASE_SCOPES + (CAPTION_SCOPE,) if include_caption_scope else BASE_SCOPES
        )
        params = {
            "client_id": self.config.youtube_oauth_client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": " ".join(requested_scopes),
            "access_type": "offline",
            "prompt": "select_account consent" if select_account else "consent",
            "include_granted_scopes": "true",
            "state": state,
        }
        if code_challenge:
            params["code_challenge"] = code_challenge
            params["code_challenge_method"] = "S256"
        return f"{AUTHORIZE_URL}?{urlencode(params)}"

    def exchange_code(
        self, *, code: str, redirect_uri: str, code_verifier: Optional[str] = None
    ) -> OAuthTokens:
        data = {
            "code": code,
            "client_id": self.config.youtube_oauth_client_id,
            "client_secret": self.config.youtube_oauth_client_secret,
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
        }
        if code_verifier:
            data["code_verifier"] = code_verifier
        response = self.http.post(
            TOKEN_URL,
            data=data,
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        if response.status_code >= 400:
            raise SocialProviderError(
                f"YouTube token exchange failed: {self._extract_error(response)}"
            )
        return self._parse_tokens(response.json())

    def refresh_tokens(self, refresh_token: str) -> OAuthTokens:
        response = self.http.post(
            TOKEN_URL,
            data={
                "refresh_token": refresh_token,
                "client_id": self.config.youtube_oauth_client_id,
                "client_secret": self.config.youtube_oauth_client_secret,
                "grant_type": "refresh_token",
            },
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        if response.status_code >= 500:
            raise SocialProviderError(
                f"YouTube token refresh failed: {self._extract_error(response)}",
                retryable=True,
            )
        if response.status_code >= 400:
            # ``invalid_grant``: the user removed the app's access (or Google
            # expired the grant). Any other error is ours, e.g. a bad client.
            raise SocialProviderError(
                f"YouTube token refresh failed: {self._extract_error(response)}",
                reauth=True,
                revoked=_oauth_error(response) == "invalid_grant",
            )
        tokens = self._parse_tokens(response.json())
        # Google only returns the refresh token on the first exchange.
        tokens.refresh_token = tokens.refresh_token or refresh_token
        return tokens

    @staticmethod
    def _parse_tokens(payload: Dict[str, Any]) -> OAuthTokens:
        access_token = payload.get("access_token")
        if not access_token:
            raise SocialProviderError("YouTube did not return an access token")
        expires_in = payload.get("expires_in")
        expires_at = None
        if expires_in:
            expires_at = datetime.now(timezone.utc) + timedelta(seconds=int(expires_in))
        return OAuthTokens(
            access_token=access_token,
            refresh_token=payload.get("refresh_token"),
            expires_at=expires_at,
            scopes=payload.get("scope"),
            raw=payload,
        )

    def fetch_channels(self, access_token: str) -> List[Dict[str, Any]]:
        """Retrieve all YouTube channels accessible under this OAuth token."""
        response = self.http.get(
            f"{API_BASE}/channels",
            params={"part": "snippet,status,statistics", "mine": "true", "maxResults": 50},
            headers=self._auth_headers(access_token),
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(response, "load the YouTube channels")
        items = response.json().get("items") or []
        if not items:
            raise SocialProviderError(
                "This Google account has no YouTube channel. Create a channel or pick a Brand Account with a channel.",
                gone=True,
            )
        channels: List[Dict[str, Any]] = []
        for channel in items:
            channel_id = channel.get("id")
            if not channel_id:
                continue
            snippet = channel.get("snippet", {})
            statistics = channel.get("statistics", {})
            thumbnails = snippet.get("thumbnails", {})
            avatar = (
                thumbnails.get("high")
                or thumbnails.get("medium")
                or thumbnails.get("default")
                or {}
            ).get("url")
            channels.append(
                {
                    "channel_id": channel_id,
                    "title": snippet.get("title") or channel_id,
                    "custom_url": snippet.get("customUrl"),
                    "thumbnail_url": avatar,
                    "description": snippet.get("description"),
                    "is_linked": bool(channel.get("status", {}).get("isLinked", True)),
                    "subscriber_count": _to_int(statistics.get("subscriberCount")),
                    "view_count": _to_int(statistics.get("viewCount")),
                    "video_count": _to_int(statistics.get("videoCount")),
                }
            )
        if not channels:
            raise SocialProviderError(
                "YouTube returned no valid channel IDs for this authorization.",
                gone=True,
            )
        return channels

    def fetch_profile(self, access_token: str) -> AccountProfile:
        channels = self.fetch_channels(access_token)
        channel = channels[0]
        return AccountProfile(
            external_account_id=channel["channel_id"],
            display_name=channel["title"],
            username=channel.get("custom_url"),
            avatar_url=channel.get("thumbnail_url"),
            metadata={
                "channel_id": channel["channel_id"],
                "custom_url": channel.get("custom_url"),
            },
        )

    def fetch_video_categories(
        self,
        *,
        access_token: Optional[str] = None,
        api_key: Optional[str] = None,
        region_code: str = "IN",
    ) -> List[Dict[str, Any]]:
        """Retrieve assignable YouTube video categories for ``region_code``."""
        region = (region_code or "IN").strip().upper() or "IN"
        params: Dict[str, Any] = {"part": "snippet", "regionCode": region}
        headers: Dict[str, str] = {}
        if access_token:
            headers = self._auth_headers(access_token)
        elif api_key:
            params["key"] = api_key
        else:
            raise SocialProviderError(
                "Connect a YouTube channel or configure YOUTUBE_DATA_API_KEY to load categories."
            )
        response = self.http.get(
            f"{API_BASE}/videoCategories",
            params=params,
            headers=headers,
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(response, f"load YouTube categories for region {region}")
        categories: List[Dict[str, Any]] = []
        for item in response.json().get("items") or []:
            snippet = item.get("snippet") or {}
            if not snippet.get("assignable", False):
                continue
            cat_id = str(item.get("id") or "").strip()
            cat_title = str(snippet.get("title") or "").strip()
            if cat_id and cat_title:
                categories.append(
                    {
                        "id": cat_id,
                        "title": cat_title,
                        "assignable": True,
                        "region_code": region,
                    }
                )
        categories.sort(key=lambda c: c["title"].lower())
        return categories

    def revoke_tokens(
        self, access_token: Optional[str], refresh_token: Optional[str]
    ) -> bool:
        # Revoking the refresh token ends the whole grant, access tokens included.
        token = refresh_token or access_token
        if not token:
            return False
        response = self.http.post(
            REVOKE_URL,
            data={"token": token},
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        if response.status_code >= 400:
            raise SocialProviderError(
                f"YouTube token revocation failed: {self._extract_error(response)}"
            )
        return True

    # -- publishing -----------------------------------------------------
    def publish(self, access_token: str, request: PublishRequest) -> PublishResult:
        privacy = PRIVACY_MAP.get(request.privacy_level, "private")
        title = (request.title or "").strip()[:TITLE_MAX_LENGTH] or "Untitled clip"
        hashtags = list(request.hashtags)
        if not any(tag.lower().lstrip("#") == "shorts" for tag in hashtags):
            hashtags.append("Shorts")
        description = build_caption(request.caption, hashtags, DESCRIPTION_MAX_LENGTH)
        tags = [tag.lstrip("#") for tag in hashtags if tag.strip("# ")][:30]

        file_size = os.path.getsize(request.file_path)
        metadata = {
            "snippet": {
                "title": title,
                "description": description,
                "tags": tags,
                "categoryId": "22",
            },
            "status": {
                "privacyStatus": privacy,
                "selfDeclaredMadeForKids": False,
            },
        }
        init_response = self.http.post(
            UPLOAD_URL,
            params={"uploadType": "resumable", "part": "snippet,status"},
            headers={
                **self._auth_headers(access_token),
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Type": "video/mp4",
                "X-Upload-Content-Length": str(file_size),
            },
            json=metadata,
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(init_response, "start the YouTube upload")
        upload_url = init_response.headers.get("Location")
        if not upload_url:
            raise SocialProviderError("YouTube did not return an upload session URL")

        # Once the bytes are sent YouTube may create the video even if the
        # response never arrives.
        with ambiguous_outcome("upload the video to YouTube"):
            with open(request.file_path, "rb") as handle:
                upload_response = self.http.put(
                    upload_url,
                    data=handle,
                    headers={
                        **self._auth_headers(access_token),
                        "Content-Type": "video/mp4",
                        "Content-Length": str(file_size),
                    },
                    timeout=max(DEFAULT_HTTP_TIMEOUT, 900),
                )
            self._raise_for_status(upload_response, "upload the video to YouTube")
            payload = upload_response.json()
        video_id = payload.get("id")
        if not video_id:
            raise SocialProviderError("YouTube upload finished without a video id")
        return PublishResult(
            external_post_id=video_id,
            external_url=f"https://www.youtube.com/shorts/{video_id}",
            raw=payload,
        )

    def init_resumable_upload(
        self,
        access_token: str,
        *,
        file_size: int,
        title: str,
        description: str = "",
        tags: Optional[List[str]] = None,
        category_id: Optional[str] = None,
        language: Optional[str] = None,
        privacy_status: str = "private",
        publish_at: Optional[datetime] = None,
        notify_subscribers: bool = True,
        paid_promotion: Optional[bool] = None,
        contains_synthetic_media: Optional[bool] = None,
        made_for_kids: Optional[bool] = None,
        content_type: str = "video/mp4",
    ) -> str:
        """Start a YouTube resumable upload session and return the session URL."""
        validated = validate_youtube_metadata(
            title=title,
            description=description,
            tags=tags,
            category_id=category_id,
            language=language,
            privacy_status=privacy_status,
            publish_at=publish_at,
        )
        snippet: Dict[str, Any] = {
            "title": validated["title"],
            "description": validated["description"],
        }
        if validated["tags"]:
            snippet["tags"] = validated["tags"]
        if validated["category_id"]:
            snippet["categoryId"] = validated["category_id"]
        if validated.get("language"):
            snippet["defaultLanguage"] = validated["language"]
            snippet["defaultAudioLanguage"] = validated["language"]

        status_body: Dict[str, Any] = {
            "privacyStatus": validated["privacy_status"],
        }
        if made_for_kids is not None:
            status_body["selfDeclaredMadeForKids"] = bool(made_for_kids)
        if contains_synthetic_media is not None:
            status_body["containsSyntheticMedia"] = bool(contains_synthetic_media)
        if validated["publish_at_iso"]:
            status_body["publishAt"] = validated["publish_at_iso"]

        parts = ["snippet", "status"]
        body: Dict[str, Any] = {
            "snippet": snippet,
            "status": status_body,
        }
        if paid_promotion is not None:
            parts.append("paidProductPlacementDetails")
            body["paidProductPlacementDetails"] = {
                "hasPaidProductPlacement": bool(paid_promotion)
            }

        params = {
            "uploadType": "resumable",
            "part": ",".join(parts),
            "notifySubscribers": "true" if notify_subscribers else "false",
        }
        init_response = self.http.post(
            UPLOAD_URL,
            params=params,
            headers={
                **self._auth_headers(access_token),
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Type": content_type,
                "X-Upload-Content-Length": str(file_size),
            },
            json=body,
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(init_response, "start the YouTube resumable upload")
        upload_url = init_response.headers.get("Location")
        if not upload_url:
            raise SocialProviderError("YouTube did not return an upload session URL")
        return upload_url

    def query_resumable_upload_status(
        self,
        session_url: str,
        access_token: str,
        total_bytes: int,
    ) -> Tuple[str, Any]:
        """Query an existing YouTube resumable upload session.

        Returns ``("complete", payload)``, ``("incomplete", next_byte)``,
        or ``("expired", 0)``.
        """
        try:
            response = self.http.put(
                session_url,
                headers={
                    **self._auth_headers(access_token),
                    "Content-Length": "0",
                    "Content-Range": f"bytes */{total_bytes}",
                },
                timeout=DEFAULT_HTTP_TIMEOUT,
            )
        except requests.RequestException as exc:
            raise SocialProviderError(
                f"Could not check YouTube resumable upload status ({type(exc).__name__})",
                retryable=True,
            ) from None

        if response.status_code in (200, 201):
            payload = _json_or_none(response)
            if isinstance(payload, dict) and payload.get("id"):
                return ("complete", payload)
            raise SocialProviderError(
                "YouTube returned success for upload status without a video payload",
                outcome_unknown=True,
            )
        if response.status_code == 308:
            range_header = response.headers.get("Range") or ""
            match = _RANGE_RE.search(range_header)
            next_byte = int(match.group(1)) + 1 if match else 0
            return ("incomplete", min(next_byte, total_bytes))
        if response.status_code in (404, 410):
            return ("expired", 0)
        self._raise_for_status(response, "check YouTube resumable upload status")
        return ("expired", 0)

    def upload_resumable_chunk(
        self,
        session_url: str,
        access_token: str,
        file_path: str,
        *,
        offset: int,
        total_bytes: int,
        chunk_size: int = RESUMABLE_CHUNK_BYTES,
    ) -> Tuple[str, Any]:
        """Upload a single aligned chunk starting at ``offset``.

        Returns ``("complete", payload)`` or ``("incomplete", next_offset)``.
        """
        if total_bytes <= 0:
            raise SocialProviderError("Video file is empty and cannot be uploaded.")
        effective_chunk = max(256 * 1024, (chunk_size // (256 * 1024)) * (256 * 1024))
        with open(file_path, "rb") as handle:
            handle.seek(offset)
            chunk = handle.read(effective_chunk)
        if not chunk:
            raise SocialProviderError(
                "Unexpected EOF before completing YouTube resumable upload.",
                outcome_unknown=True,
            )
        end_byte = offset + len(chunk) - 1
        is_final = end_byte + 1 >= total_bytes
        headers = {
            **self._auth_headers(access_token),
            "Content-Type": "video/mp4",
            "Content-Length": str(len(chunk)),
            "Content-Range": f"bytes {offset}-{end_byte}/{total_bytes}",
        }
        try:
            response = self.http.put(
                session_url,
                data=chunk,
                headers=headers,
                timeout=max(DEFAULT_HTTP_TIMEOUT, 300),
            )
        except requests.ConnectTimeout:
            raise SocialProviderError(
                "Timed out connecting to YouTube upload server.",
                retryable=True,
            ) from None
        except requests.RequestException as exc:
            if is_final:
                raise SocialProviderError(
                    f"Lost contact with YouTube at upload completion ({type(exc).__name__}).",
                    outcome_unknown=True,
                    retryable=True,
                ) from None
            raise SocialProviderError(
                f"Network interruption during YouTube chunk upload ({type(exc).__name__}).",
                retryable=True,
            ) from None

        if response.status_code in (200, 201):
            payload = _json_or_none(response)
            if not isinstance(payload, dict) or not payload.get("id"):
                raise SocialProviderError(
                    "YouTube upload completed without a video id",
                    outcome_unknown=True,
                )
            return ("complete", payload)
        if response.status_code == 308:
            range_header = response.headers.get("Range") or ""
            match = _RANGE_RE.search(range_header)
            next_offset = int(match.group(1)) + 1 if match else (end_byte + 1)
            return ("incomplete", min(next_offset, total_bytes))
        if response.status_code in (404, 410):
            raise SocialProviderError(
                "YouTube resumable upload session expired before completion.",
                retryable=True,
                rejected=True,
            )
        self._raise_for_status(response, "upload the video chunk to YouTube")
        raise SocialProviderError(
            "YouTube resumable upload returned an unexpected response.",
            outcome_unknown=True,
        )

    def upload_resumable_chunks(
        self,
        session_url: str,
        access_token: str,
        file_path: str,
        *,
        start_byte: int = 0,
        chunk_size: int = RESUMABLE_CHUNK_BYTES,
        on_progress: Optional[Callable[[int, int], None]] = None,
    ) -> Dict[str, Any]:
        """Stream a video file in chunks to a YouTube resumable upload session."""
        total_bytes = os.path.getsize(file_path)
        if total_bytes <= 0:
            raise SocialProviderError("Video file is empty and cannot be uploaded.")
        effective_chunk = max(256 * 1024, (chunk_size // (256 * 1024)) * (256 * 1024))
        offset = max(0, min(start_byte, total_bytes))

        with open(file_path, "rb") as handle:
            if offset > 0:
                handle.seek(offset)
            while offset < total_bytes:
                chunk = handle.read(effective_chunk)
                if not chunk:
                    break
                end_byte = offset + len(chunk) - 1
                is_final = end_byte + 1 >= total_bytes
                headers = {
                    **self._auth_headers(access_token),
                    "Content-Type": "video/mp4",
                    "Content-Length": str(len(chunk)),
                    "Content-Range": f"bytes {offset}-{end_byte}/{total_bytes}",
                }
                try:
                    response = self.http.put(
                        session_url,
                        data=chunk,
                        headers=headers,
                        timeout=max(DEFAULT_HTTP_TIMEOUT, 300),
                    )
                except requests.ConnectTimeout:
                    raise SocialProviderError(
                        "Timed out connecting to YouTube upload server.",
                        retryable=True,
                    ) from None
                except requests.RequestException as exc:
                    if is_final:
                        raise SocialProviderError(
                            f"Lost contact with YouTube at upload completion ({type(exc).__name__}).",
                            outcome_unknown=True,
                            retryable=True,
                        ) from None
                    raise SocialProviderError(
                        f"Network interruption during YouTube chunk upload ({type(exc).__name__}).",
                        retryable=True,
                    ) from None

                if response.status_code in (200, 201):
                    if on_progress:
                        on_progress(total_bytes, total_bytes)
                    payload = _json_or_none(response)
                    if not isinstance(payload, dict) or not payload.get("id"):
                        raise SocialProviderError(
                            "YouTube upload completed without a video id",
                            outcome_unknown=True,
                        )
                    return payload
                if response.status_code == 308:
                    range_header = response.headers.get("Range") or ""
                    match = _RANGE_RE.search(range_header)
                    offset = int(match.group(1)) + 1 if match else (end_byte + 1)
                    if on_progress:
                        on_progress(offset, total_bytes)
                    if offset != end_byte + 1:
                        handle.seek(offset)
                    continue
                if response.status_code in (404, 410):
                    raise SocialProviderError(
                        "YouTube resumable upload session expired before completion.",
                        retryable=True,
                        rejected=True,
                    )
                self._raise_for_status(response, "upload the video chunk to YouTube")

        raise SocialProviderError(
            "YouTube resumable upload ended without a confirmation payload.",
            outcome_unknown=True,
        )

    def upload_caption(
        self,
        access_token: str,
        *,
        video_id: str,
        subtitle_content: str,
        language: Optional[str] = None,
        name: str = "Subtitles",
        is_draft: bool = False,
    ) -> Dict[str, Any]:
        """Upload a timed subtitle/caption track (.srt or .vtt) via ``captions.insert``."""
        clean_body = (subtitle_content or "").strip()
        if not clean_body:
            raise ValueError("Subtitle content is empty.")
        encoded_sub = clean_body.encode("utf-8")
        if len(encoded_sub) > SUBTITLE_MAX_BYTES:
            raise ValueError("Subtitle file exceeds the 2 MB limit.")

        lang = validate_bcp47_language(language) or "en"
        track_name = (name or "Subtitles").strip()[:100] or "Subtitles"
        metadata_json = json.dumps(
            {
                "snippet": {
                    "videoId": video_id,
                    "language": lang,
                    "name": track_name,
                    "isDraft": bool(is_draft),
                }
            }
        ).encode("utf-8")

        boundary = f"clipscast_yt_cap_{secrets.token_hex(12)}"
        body = (
            f"--{boundary}\r\n"
            "Content-Type: application/json; charset=UTF-8\r\n\r\n"
        ).encode("utf-8") + metadata_json + (
            f"\r\n--{boundary}\r\n"
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("utf-8") + encoded_sub + f"\r\n--{boundary}--\r\n".encode("utf-8")

        response = self.http.post(
            CAPTIONS_UPLOAD_URL,
            params={"uploadType": "multipart", "part": "snippet"},
            headers={
                **self._auth_headers(access_token),
                "Content-Type": f"multipart/related; boundary={boundary}",
            },
            data=body,
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        if response.status_code == 403:
            raise SocialProviderError(
                "YouTube denied caption upload permission. Grant YouTube caption permission (youtube.force-ssl) on this channel without disconnecting video uploads.",
                reauth=True,
                rejected=True,
            )
        self._raise_for_status(response, "upload YouTube subtitles")
        return _json_or_none(response) or {"ok": True}

    def list_captions(
        self, access_token: str, video_id: str
    ) -> List[Dict[str, Any]]:
        """List existing caption tracks for a YouTube video via captions.list."""
        response = self.http.get(
            "https://www.googleapis.com/youtube/v3/captions",
            params={"part": "snippet", "videoId": video_id.strip()},
            headers=self._auth_headers(access_token),
            timeout=20.0,
        )
        if response.status_code == 403:
            return []
        if response.status_code != 200:
            return []
        payload = _json_or_none(response) or {}
        items = payload.get("items") or []
        return [
            {
                "id": it.get("id"),
                "name": (it.get("snippet") or {}).get("name"),
                "language": (it.get("snippet") or {}).get("language"),
                "is_draft": (it.get("snippet") or {}).get("isDraft", False),
                "status": (it.get("snippet") or {}).get("status"),
                "kind": it.get("kind"),
            }
            for it in items
        ]

    def fetch_video_statistics_details(
        self, access_token: str, video_ids: List[str]
    ) -> Dict[str, Dict[str, Any]]:
        """Fetch viewCount, likeCount, commentCount and snippet details for up to 50 YouTube video IDs per call."""
        cleaned = [vid.strip() for vid in video_ids if vid and vid.strip()]
        if not cleaned:
            return {}
        stats: Dict[str, Dict[str, Any]] = {}
        for i in range(0, len(cleaned), 50):
            chunk = cleaned[i : i + 50]
            response = self.http.get(
                "https://www.googleapis.com/youtube/v3/videos",
                params={"part": "statistics,snippet", "id": ",".join(chunk)},
                headers=self._auth_headers(access_token),
                timeout=20.0,
            )
            if response.status_code != 200:
                continue
            payload = _json_or_none(response) or {}
            for item in payload.get("items") or []:
                vid = item.get("id")
                if not vid:
                    continue
                s = item.get("statistics") or {}
                snippet = item.get("snippet") or {}
                stats[vid] = {
                    "views": int(s.get("viewCount") or 0),
                    "likes": int(s.get("likeCount") or 0),
                    "comments": int(s.get("commentCount") or 0),
                    "title": snippet.get("title"),
                    "description": snippet.get("description"),
                    "category_id": snippet.get("categoryId"),
                }
        return stats

    def delete_video(self, access_token: str, video_id: str) -> bool:
        """Delete an uploaded video on YouTube via Data API v3 ``videos.delete``."""
        response = self.http.delete(
            "https://www.googleapis.com/youtube/v3/videos",
            params={"id": video_id.strip()},
            headers=self._auth_headers(access_token),
            timeout=20.0,
        )
        if response.status_code in {200, 204, 404}:
            return True
        if response.status_code == 401:
            raise SocialProviderError("YouTube access expired; reconnect this channel.", reauth=True)
        if response.status_code == 403:
            raise SocialProviderError("Permission denied deleting video on YouTube.", rejected=True)
        raise SocialProviderError(f"YouTube delete failed ({response.status_code}).")

    def _query_analytics_report(
        self,
        access_token: str,
        *,
        channel_id: Optional[str] = None,
        start_date: str,
        end_date: str,
        metrics: str,
        dimensions: Optional[str] = None,
        sort: Optional[str] = None,
        max_results: Optional[int] = None,
        filters: Optional[str] = None,
    ) -> Tuple[int, Optional[Dict[str, Any]], Optional[str]]:
        """Query YouTube Analytics API v2 trying explicit channel ID first, then channel==MINE."""
        targets = [f"channel=={channel_id}", "channel==MINE"] if channel_id else ["channel==MINE"]
        last_status = 500
        last_error: Optional[str] = None
        for ids_target in targets:
            params: Dict[str, Any] = {
                "ids": ids_target,
                "startDate": start_date,
                "endDate": end_date,
                "metrics": metrics,
            }
            if dimensions:
                params["dimensions"] = dimensions
            if sort:
                params["sort"] = sort
            if max_results:
                params["maxResults"] = max_results
            if filters:
                params["filters"] = filters
            try:
                response = self.http.get(
                    "https://youtubeanalytics.googleapis.com/v2/reports",
                    params=params,
                    headers=self._auth_headers(access_token),
                    timeout=20.0,
                )
            except requests.RequestException as exc:
                last_status = 503
                last_error = f"Network error querying YouTube Analytics API ({type(exc).__name__})."
                continue
            last_status = response.status_code
            if response.status_code == 200:
                return 200, _json_or_none(response) or {}, None
            last_error = self._extract_error(response)
            if response.status_code in (400, 401):
                # 400 usually means metric/dimension combo not supported; don't retry MINE unless channel_id caused it
                if ids_target == "channel==MINE" or response.status_code == 401:
                    break
        return last_status, None, last_error

    def fetch_youtube_analytics_report(
        self,
        access_token: str,
        *,
        channel_id: Optional[str] = None,
        days: int = 30,
    ) -> Dict[str, Any]:
        """Fetch daily watch time, views, engaged views, retention, and subscribers from YouTube Analytics API."""
        end_dt = datetime.now(timezone.utc).date()
        start_dt = end_dt - timedelta(days=max(1, min(days, 90)))
        start_iso = start_dt.isoformat()
        end_iso = end_dt.isoformat()

        extended_metrics = (
            "views,engagedViews,estimatedMinutesWatched,averageViewDuration,"
            "averageViewPercentage,likes,comments,shares,subscribersGained,subscribersLost"
        )
        core_metrics = "views,estimatedMinutesWatched,averageViewDuration,likes,comments,subscribersGained"

        status_code, payload, err = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics=extended_metrics,
            dimensions="day",
            sort="day",
        )
        if status_code == 400:
            status_code, payload, err = self._query_analytics_report(
                access_token,
                channel_id=channel_id,
                start_date=start_iso,
                end_date=end_iso,
                metrics=core_metrics,
                dimensions="day",
                sort="day",
            )
        if status_code != 200 or payload is None:
            return {"available": False, "rows": [], "error": err, "status_code": status_code}

        headers = [h.get("name") for h in (payload.get("columnHeaders") or [])]
        rows = []
        for raw in payload.get("rows") or []:
            row = dict(zip(headers, raw))
            views_val = int(row.get("views") or 0)
            engaged_val = int(row.get("engagedViews") or 0) if "engagedViews" in row else None
            rows.append(
                {
                    "date": str(row.get("day") or ""),
                    "views": views_val,
                    "engaged_views": engaged_val,
                    "watch_minutes": float(row.get("estimatedMinutesWatched") or 0),
                    "avg_duration_seconds": float(row.get("averageViewDuration") or 0),
                    "avg_view_percentage": float(row.get("averageViewPercentage") or 0)
                    if "averageViewPercentage" in row
                    else None,
                    "likes": int(row.get("likes") or 0),
                    "comments": int(row.get("comments") or 0),
                    "shares": int(row.get("shares") or 0) if "shares" in row else 0,
                    "subscribers_gained": int(row.get("subscribersGained") or 0),
                    "subscribers_lost": int(row.get("subscribersLost") or 0)
                    if "subscribersLost" in row
                    else 0,
                }
            )
        return {"available": True, "rows": rows, "error": None, "status_code": 200}

    def fetch_youtube_analytics_breakdowns(
        self,
        access_token: str,
        *,
        channel_id: Optional[str] = None,
        days: int = 30,
    ) -> Dict[str, Any]:
        """Fetch device types, audience demographics (age/gender), traffic sources, playback locations, and per-video retention."""
        end_dt = datetime.now(timezone.utc).date()
        start_dt = end_dt - timedelta(days=max(1, min(days, 90)))
        start_iso = start_dt.isoformat()
        end_iso = end_dt.isoformat()

        def _rows(payload: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
            if not payload:
                return []
            cols = [h.get("name") for h in (payload.get("columnHeaders") or [])]
            return [dict(zip(cols, r)) for r in (payload.get("rows") or [])]

        # 1. Devices
        _, dev_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="views,estimatedMinutesWatched",
            dimensions="deviceType",
            sort="-views",
        )
        devices = [
            {
                "device": str(r.get("deviceType") or "UNKNOWN"),
                "views": int(r.get("views") or 0),
                "watch_minutes": round(float(r.get("estimatedMinutesWatched") or 0), 1),
            }
            for r in _rows(dev_payload)
        ]

        # 2. Audience age group & gender
        st_age, age_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="viewerPercentage",
            dimensions="ageGroup,gender",
            sort="ageGroup",
        )
        if st_age != 200:
            _, age_payload, _ = self._query_analytics_report(
                access_token,
                channel_id=channel_id,
                start_date=start_iso,
                end_date=end_iso,
                metrics="viewerPercentage",
                dimensions="ageGroup",
                sort="ageGroup",
            )
        demographics = [
            {
                "age_group": str(r.get("ageGroup") or "UNKNOWN"),
                "gender": str(r.get("gender") or "all"),
                "viewer_percentage": round(float(r.get("viewerPercentage") or 0), 2),
            }
            for r in _rows(age_payload)
        ]

        # 3. Traffic sources (reach)
        _, traffic_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="views,estimatedMinutesWatched",
            dimensions="insightTrafficSourceType",
            sort="-views",
        )
        traffic_sources = [
            {
                "source": str(r.get("insightTrafficSourceType") or "UNKNOWN"),
                "views": int(r.get("views") or 0),
                "watch_minutes": round(float(r.get("estimatedMinutesWatched") or 0), 1),
            }
            for r in _rows(traffic_payload)
        ]

        # 4. Playback locations (Shorts feed vs watch page vs embedded)
        _, loc_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="views,estimatedMinutesWatched",
            dimensions="insightPlaybackLocationType",
            sort="-views",
        )
        playback_locations = [
            {
                "location": str(r.get("insightPlaybackLocationType") or "UNKNOWN"),
                "views": int(r.get("views") or 0),
                "watch_minutes": round(float(r.get("estimatedMinutesWatched") or 0), 1),
            }
            for r in _rows(loc_payload)
        ]

        # 4b. Geographies (Countries)
        st_geo, geo_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="views,estimatedMinutesWatched,averageViewPercentage",
            dimensions="country",
            sort="-views",
            max_results=20,
        )
        if st_geo == 400:
            _, geo_payload, _ = self._query_analytics_report(
                access_token,
                channel_id=channel_id,
                start_date=start_iso,
                end_date=end_iso,
                metrics="views,estimatedMinutesWatched",
                dimensions="country",
                sort="-views",
                max_results=20,
            )
        countries = [
            {
                "country": str(r.get("country") or "UNKNOWN"),
                "views": int(r.get("views") or 0),
                "watch_minutes": round(float(r.get("estimatedMinutesWatched") or 0), 1),
                "avg_view_percentage": round(float(r.get("averageViewPercentage") or 0), 1)
                if "averageViewPercentage" in r
                else None,
            }
            for r in _rows(geo_payload)
        ]

        # 5. Per-video retention & engaged view rate
        st_vid, vid_payload, _ = self._query_analytics_report(
            access_token,
            channel_id=channel_id,
            start_date=start_iso,
            end_date=end_iso,
            metrics="views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares",
            dimensions="video",
            sort="-views",
            max_results=25,
        )
        if st_vid == 400:
            _, vid_payload, _ = self._query_analytics_report(
                access_token,
                channel_id=channel_id,
                start_date=start_iso,
                end_date=end_iso,
                metrics="views,estimatedMinutesWatched,averageViewDuration,likes,comments",
                dimensions="video",
                sort="-views",
                max_results=25,
            )
        video_metrics: Dict[str, Dict[str, Any]] = {}
        for r in _rows(vid_payload):
            vid = str(r.get("video") or "")
            if not vid:
                continue
            v_views = int(r.get("views") or 0)
            v_engaged = int(r.get("engagedViews") or 0) if "engagedViews" in r else None
            engaged_rate = (
                round((v_engaged / v_views) * 100.0, 1)
                if v_engaged is not None and v_views > 0
                else None
            )
            video_metrics[vid] = {
                "views": v_views,
                "engaged_views": v_engaged,
                "engaged_view_rate": engaged_rate,
                "swipe_away_proxy_rate": round(max(0.0, 100.0 - engaged_rate), 1)
                if engaged_rate is not None
                else None,
                "watch_minutes": round(float(r.get("estimatedMinutesWatched") or 0), 1),
                "avg_duration_seconds": round(float(r.get("averageViewDuration") or 0), 1),
                "avg_view_percentage": round(float(r.get("averageViewPercentage") or 0), 1)
                if "averageViewPercentage" in r
                else None,
                "likes": int(r.get("likes") or 0),
                "comments": int(r.get("comments") or 0),
                "shares": int(r.get("shares") or 0) if "shares" in r else 0,
            }

        return {
            "devices": devices,
            "demographics": demographics,
            "traffic_sources": traffic_sources,
            "playback_locations": playback_locations,
            "countries": countries,
            "video_metrics": video_metrics,
        }

    def fetch_trending_videos(
        self,
        *,
        access_token: Optional[str] = None,
        api_key: Optional[str] = None,
        region_code: str = "IN",
        category_id: Optional[str] = None,
        query: Optional[str] = None,
        max_results: int = 12,
    ) -> List[Dict[str, Any]]:
        """Fetch high-performing / trending videos in a category or topic to guide clip selection."""
        headers = self._auth_headers(access_token) if access_token else {}
        limit = max(1, min(max_results, 25))
        if query and query.strip():
            search_params: Dict[str, Any] = {
                "part": "snippet",
                "type": "video",
                "order": "viewCount",
                "q": query.strip(),
                "regionCode": (region_code or "IN").upper()[:2],
                "maxResults": limit,
            }
            if category_id and category_id.strip():
                search_params["videoCategoryId"] = category_id.strip()
            if api_key and not access_token:
                search_params["key"] = api_key
            s_resp = self.http.get(
                "https://www.googleapis.com/youtube/v3/search",
                params=search_params,
                headers=headers,
                timeout=20.0,
            )
            if s_resp.status_code != 200:
                return []
            ids = [
                item.get("id", {}).get("videoId")
                for item in ((_json_or_none(s_resp) or {}).get("items") or [])
                if item.get("id", {}).get("videoId")
            ]
            if not ids:
                return []
            v_params: Dict[str, Any] = {"part": "snippet,statistics", "id": ",".join(ids)}
        else:
            v_params = {
                "part": "snippet,statistics",
                "chart": "mostPopular",
                "regionCode": (region_code or "IN").upper()[:2],
                "maxResults": limit,
            }
            if category_id and category_id.strip():
                v_params["videoCategoryId"] = category_id.strip()
        if api_key and not access_token:
            v_params["key"] = api_key

        resp = self.http.get(
            "https://www.googleapis.com/youtube/v3/videos",
            params=v_params,
            headers=headers,
            timeout=20.0,
        )
        if resp.status_code != 200:
            return []
        out: List[Dict[str, Any]] = []
        for item in (_json_or_none(resp) or {}).get("items") or []:
            vid = item.get("id")
            if not vid:
                continue
            sn = item.get("snippet") or {}
            st = item.get("statistics") or {}
            views = int(st.get("viewCount") or 0)
            likes = int(st.get("likeCount") or 0)
            comments = int(st.get("commentCount") or 0)
            thumbs = sn.get("thumbnails") or {}
            thumb = (thumbs.get("high") or thumbs.get("medium") or thumbs.get("default") or {}).get("url")
            engagement = ((likes + comments) / views * 100.0) if views > 0 else 0.0
            out.append(
                {
                    "video_id": vid,
                    "url": f"https://www.youtube.com/watch?v={vid}",
                    "title": sn.get("title") or "",
                    "channel_title": sn.get("channelTitle") or "",
                    "category_id": sn.get("categoryId"),
                    "published_at": sn.get("publishedAt"),
                    "thumbnail_url": thumb,
                    "views": views,
                    "likes": likes,
                    "comments": comments,
                    "engagement_rate": round(engagement, 2),
                }
            )
        out.sort(key=lambda v: v["views"], reverse=True)
        return out

    def fetch_videos_status(
        self, access_token: str, video_ids: List[str]
    ) -> Dict[str, Dict[str, Any]]:
        """Fetch snippet, status, and processingDetails for up to 50 videos."""
        ids = list(dict.fromkeys(video_id for video_id in video_ids if video_id))
        if not ids:
            return {}
        if len(ids) > VIDEOS_PER_REQUEST:
            raise ValueError(f"At most {VIDEOS_PER_REQUEST} videos per request")
        response = self.http.get(
            f"{API_BASE}/videos",
            params={
                "part": "snippet,status,processingDetails",
                "id": ",".join(ids),
                "maxResults": len(ids),
            },
            headers=self._auth_headers(access_token),
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(response, "load YouTube video status")
        return {
            item["id"]: item
            for item in response.json().get("items") or []
            if item.get("id")
        }

    # -- analytics ------------------------------------------------------
    def fetch_metrics(
        self, access_token: str, external_post_id: str, account_metadata: Dict[str, Any]
    ) -> PostMetrics:
        response = self.http.get(
            f"{API_BASE}/videos",
            params={"part": "statistics", "id": external_post_id},
            headers=self._auth_headers(access_token),
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(response, "load YouTube statistics")
        items = response.json().get("items") or []
        if not items:
            raise SocialProviderError(
                "Video not found on YouTube (it may have been deleted)", gone=True
            )
        return _metrics(items[0].get("statistics", {}))

    def fetch_video_statistics(
        self, access_token: str, video_ids: List[str]
    ) -> Dict[str, PostMetrics]:
        """Statistics for up to ``VIDEOS_PER_REQUEST`` videos in one call.

        A video missing from the result no longer exists (or is no longer
        visible to this channel).
        """
        ids = list(dict.fromkeys(video_id for video_id in video_ids if video_id))
        if not ids:
            return {}
        if len(ids) > VIDEOS_PER_REQUEST:
            raise ValueError(f"At most {VIDEOS_PER_REQUEST} videos per request")
        response = self.http.get(
            f"{API_BASE}/videos",
            params={"part": "statistics", "id": ",".join(ids), "maxResults": len(ids)},
            headers=self._auth_headers(access_token),
            timeout=DEFAULT_HTTP_TIMEOUT,
        )
        self._raise_for_status(response, "load YouTube statistics")
        return {
            item["id"]: _metrics(item.get("statistics", {}))
            for item in response.json().get("items") or []
            if item.get("id")
        }

    # -- helpers --------------------------------------------------------
    @staticmethod
    def _auth_headers(access_token: str) -> Dict[str, str]:
        return {"Authorization": f"Bearer {access_token}"}

    def _raise_for_status(self, response, action: str) -> None:
        if response.status_code < 400:
            return
        message = self._extract_error(response)
        if response.status_code == 401:
            raise SocialProviderError(
                f"YouTube rejected the credentials while trying to {action}: {message}",
                reauth=True,
            )
        retryable = response.status_code in (403, 429, 500, 502, 503, 504) and (
            "quota" in message.lower()
            or "rate" in message.lower()
            or response.status_code >= 500
        )
        raise SocialProviderError(
            f"Failed to {action}: {message}",
            retryable=retryable,
            quota_exceeded=bool(_error_reasons(response) & QUOTA_REASONS),
        )


def _metrics(stats: Dict[str, Any]) -> PostMetrics:
    return PostMetrics(
        views=_to_int(stats.get("viewCount")),
        likes=_to_int(stats.get("likeCount")),
        comments=_to_int(stats.get("commentCount")),
        shares=None,
        saves=None,
        raw=stats,
    )


def _json_or_none(response) -> Any:
    try:
        return response.json()
    except ValueError:
        return None


def _oauth_error(response) -> Optional[str]:
    """The ``error`` code of an OAuth token endpoint response."""
    payload = _json_or_none(response)
    if isinstance(payload, dict) and isinstance(payload.get("error"), str):
        return payload["error"]
    return None


def _error_reasons(response) -> set:
    """``reason`` values of a Data API error (e.g. ``quotaExceeded``)."""
    payload = _json_or_none(response)
    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        return set()
    return {
        str(item.get("reason"))
        for item in error.get("errors") or []
        if isinstance(item, dict) and item.get("reason")
    }


def _to_int(value: Any) -> Optional[int]:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None
