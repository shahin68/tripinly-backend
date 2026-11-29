# Draft: wording for deleting a suspended account (Privacy Policy and Terms)

Draft for the stage 11 legal texts. Shahin's lawyer reviews it before anything is published (Shahin, 2026-11-29).

## Privacy Policy: "What we keep after you delete your account"

If your account was suspended when you deleted it, we keep a scrambled code made from your Google or Apple sign-in for
one year. It isn't your email or your name, and it can't be turned back into either; it only lets us recognise the
same sign-in if it is used to create a new Tripinly account. We keep it so a suspension can't be avoided by deleting
the account and signing up again (our legitimate interest in keeping the community safe, GDPR Art. 6(1)(f)). After one
year it is deleted. Accounts that weren't suspended leave nothing like this behind.

Engineering note: a keyed hash (HMAC-SHA256 of provider + subject with a server key) in `sign_in_holds`, kept for
`SUSPENDED_SIGN_IN_HOLD_DAYS` (default 365). If that value changes, this text changes with it.

## Terms of Service: "Suspension"

If your account is suspended, you can appeal or delete your account. If you delete it, you can't use the same Google
or Apple account to sign up again for one year.
