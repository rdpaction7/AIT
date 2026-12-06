# Security Specification — AIT (Alive Internet Theory)

## 1. Data Invariants
1. **Admin Authority**: Only verified admin emails (`sapnalalwani0000@gmail.com`, `tanishqlalwani202@gmail.com` with `request.auth.token.email_verified == true`) have admin write permissions over `/media`, `/media/{mediaId}/episodes`, `/categories`, `/external_sources`, `/homepage_config`, `/premium_tiers`, `/premium_settings`, and user management fields (`status`, `role`) on `/users`.
2. **PII Isolation**: User profiles (`/users/{userId}`) contain email addresses and are strictly readable only by the owning user (`request.auth.uid == userId`) or the verified admin. Unauthenticated or non-owner `get` or `list` requests are denied.
3. **Self-Assigned Role Prevention**: On `/users/{userId}` creation, `role` MUST be `'member'` and `status` MUST be `'active'`, and `uid` MUST match `request.auth.uid`. Users cannot escalate their own `role` or `status`.
4. **Private Subcollections**: `/users/{userId}/library`, `/users/{userId}/search_history`, `/users/{userId}/integrations`, `/users/{userId}/profiles`, `/users/{userId}/entitlements`, and `/users/{userId}/daily_usage` are strictly owner-only or admin-readable.
5. **Server-Enforced Entitlements & Anti-Tamper Ad Unlocks**: `/users/{userId}/entitlements` and `/users/{userId}/daily_usage` can ONLY be created or modified by admin or server backend. Signed-in users CANNOT create, update, or delete their own entitlements or daily usage client-side to prevent fake ad unlock or quota tampering.
6. **SubProfile Protection**: Users can manage their own profiles under `/users/{userId}/profiles/{profileId}`, but the primary profile (`isPrimary: true`) cannot be deleted, and creation is bounded by schema validation.
7. **Immutable Audit Fields & Server Timestamps**: `createdAt` is equal to `request.time` on creation and immutable on update; `updatedAt` equals `request.time` on creation and update.
8. **Bounded Fields & Path Hardening**: Every document ID path variable matches `^[a-zA-Z0-9_\-]+$` and `<= 128` chars. Every string field and array field has explicit length/size bounds.

## 2. The "Dirty Dozen" Payloads (Expected `PERMISSION_DENIED`)
1. **Unauthenticated Media Create**: Anonymous user attempts `POST /media/test1` -> DENIED.
2. **Non-Admin Media Create**: Signed-in member (`other@example.com`) attempts `POST /media/test2` -> DENIED.
3. **Spoofed Unverified Admin Email**: User with `email: 'sapnalalwani0000@gmail.com'` and `email_verified: false` attempts `POST /media/test3` -> DENIED.
4. **Shadow Field Injection on Media**: Admin attempts `POST /media/test4` with extra ghost field `isVerified: true` -> DENIED.
5. **Self-Escalation on User Registration**: New user attempts `POST /users/{uid}` with `role: 'admin'` -> DENIED.
6. **PII Cross-Read**: Signed-in user A attempts `GET /users/{userB}` -> DENIED.
7. **PII Collection Scrape**: Non-admin user attempts `LIST /users` -> DENIED.
8. **Role Tampering on Profile Update**: User A attempts `UPDATE /users/{uid}` changing `role` or `status` -> DENIED.
9. **View Count Tampering**: User A attempts `UPDATE /media/{id}` changing `viewCount` by `+100` or modifying `title` -> DENIED.
10. **ID Poisoning**: User attempts `POST /users/{uid}/library/<1500-char-id>` -> DENIED.
11. **Client Self-Grant Premium Entitlement**: User attempts `POST /users/{uid}/entitlements/active` with `status: 'active'` to bypass ad watching -> DENIED.
12. **Client Daily Usage Quota Reset**: User attempts `DELETE /users/{uid}/daily_usage/2026-12-06` to reset daily watch limit -> DENIED.
