# Login and New chat: test cases

Manual cases for sign-in, sign-out and **New chat** (create a direct chat or a group), for the browser
and for Electron. Each case lists what to do and what you should see.

## Setup

1. `./run.sh` (first run creates `backend/.env`, with the demo password in `CHAT_DEMO_PASSWORD`).
   Browser: <http://127.0.0.1:4173>. Electron: `cd frontend && pnpm start` in another terminal.
2. For the big directory: `./scripts/seed-test-users.sh` creates `tester0001` … `tester1000`, each with
   its own password, in `backend/.run/test-users.csv` (git-ignored, mode 600; columns `login,display,password`).
   Open that file locally to look a password up. Do not paste it into chat, tickets or docs.
3. Two actors are enough for most cases: `alice` and `bob` (password `CHAT_DEMO_PASSWORD`), or any two
   testers from the CSV. Use a second browser profile (or Electron) for the second actor.

Display names in the seeded set are `<First> <Last>` from 40 first names and 25 last names, in a fixed
order: `tester0001` is the first first name with the first last name, and a last name changes every 40 accounts.

## A. Login

| ID | Do | Expect |
|----|----|--------|
| L1 | Open the app signed out | A sign-in form with **Account name** and **Password**; no server field |
| L2 | Sign in as `alice` with the right password | The conversation list loads (a labelled loading state first), status shows online |
| L3 | Right account name, wrong password | An error alert; stays on the form; the password field is not echoed back |
| L4 | Unknown account name, any password | The same kind of alert as L3 (the form must not reveal which accounts exist) |
| L5 | Empty account name or empty password | Cannot submit (required fields) |
| L6 | Account name `ALICE` and ` alice ` | Signs in as `alice` (names are trimmed and case-insensitive) |
| L7 | Account name with a character outside `a-z 0-9 . _ -` (for example `al ice`, `al/ice`) | Rejected, no sign-in |
| L8 | 65-character account name | Not accepted (the field caps at 64) |
| L9 | Six wrong passwords in a row for one account name (use a throwaway like `mallory`, not `alice` or `bob`) | The account is locked for about 60 s; a correct password during the lock is also refused; after 60 s sign-in works |
| L10 | Lock one account name (L9), then sign in as `bob` | `bob` signs in normally; the lock is per account name |
| L11 | Sign in, reload the page | Still signed in (session restored; a loading state, not the form flashing) |
| L12 | Browser: sign in, inspect cookies | The refresh cookie is `HttpOnly`; no token in `localStorage` or `sessionStorage` |
| L13 | Sign out | Back to the form; reload keeps you signed out; Back button does not show the list |
| L14 | Sign in as `alice` in two places, sign out in one | The other place is signed out too (sign-out ends the session everywhere) |
| L15 | Sign in as `alice`; in a terminal: `cd backend && set -a && source .env && set +a && bin/chat user disable alice` | The open session is closed and she cannot sign back in; `enable alice` lets her sign in again, with a fresh login |
| L16 | Stop the login service (`:8100`), then try to sign in | An error that says the service is unavailable, not "wrong password"; start it again and sign-in works |
| L17 | Signed in, stop one chat server (`:7001`) | The app moves to the other server in the list and stays usable; status may flicker, then online |
| L18 | Two browser tabs on the same session, sign out in tab 1 | Tab 2 ends up on the form after its next action or refresh, not in a half-signed-in state |
| L19 | Electron: sign in, quit, relaunch | Signed in again (session kept in the OS keychain) |
| L20 | Electron: sign out, quit, relaunch | Shows the form |

## B. New chat: direct

| ID | Do | Expect |
|----|----|--------|
| N1 | Click **New chat** | A dialog titled **New conversation** with **Direct** selected, a **Find people** box, focus in the box |
| N2 | Type part of a display name, for example `Anna` | Matching people appear; yourself is not offered |
| N3 | Type an account name, for example `tester0042` | That account is found |
| N4 | Type something that matches nobody | **No one found** |
| N5 | Clear the box | The results clear; no error |
| N6 | Pick one person | A direct conversation opens with them and the dialog closes; the list shows it with the person's name as its title |
| N7 | As that person, open the app | The conversation is in their list too; a message from you arrives and the unread count rises |
| N8 | Open **New chat** again and pick the same person | You land in a conversation with them; check you do not end up with two identical rows (note what happens) |
| N9 | Rapid double-click on a result | One conversation only |
| N10 | Close with the **Close** button | The dialog closes; no conversation is created |
| N11 | With 1000 accounts, type a single letter | The result list stays responsive and bounded; refine the text and the list narrows |
| N12 | Stop the backend, then search | An alert in the dialog; start the backend again and the same search works |

## C. New chat: group

| ID | Do | Expect |
|----|----|--------|
| G1 | Choose **Group** | A **Group name** field and an empty **People in the group** list appear |
| G2 | No name, no people | **Create group** is disabled |
| G3 | A name and one person | Still disabled (a group needs at least two people) |
| G4 | A name and two people | **Create group** is enabled; click it and a group opens titled with the name |
| G5 | Two people but an empty or blank name | Disabled |
| G6 | A 64-character name, then try a 65th | The field stops at 64 |
| G7 | Pick a person, then remove them with **Remove <name>** | They leave the list; **Create group** goes back to disabled if fewer than two remain |
| G8 | Pick the same person twice | Counted once (no duplicate chip) |
| G9 | Pick 20 people from the seeded set | All appear as chips; the group is created with all of them |
| G10 | Each member opens the app | The group is in every member's list with the same title |
| G11 | A member sends a message | Every member gets it; sender and order are right |
| G12 | Switch between **Direct** and **Group** with people picked | Nothing is created by switching; note whether the picks are kept |
| G13 | Group name that is only spaces, or contains emoji and accents | Spaces: refused. Emoji and accents: stored and shown unchanged, also after reload |

## D. Login and New chat together

| ID | Do | Expect |
|----|----|--------|
| X1 | Create a chat, sign out, sign in again | The chat and its title are still in the list |
| X2 | `alice` creates a chat with `bob`, then `alice` signs out | `bob` can still read and reply; `alice` sees the reply after signing in |
| X3 | Access token expiry (15 min): leave the app idle for 15+ minutes, then create a chat | It works without asking for the password again (the token is refreshed) |
| X4 | Disable a user (L15) who is in a group | The group keeps working for the others |
| X5 | Sign in as a tester from the CSV, create a chat with `alice` | `alice` sees it; the tester's display name is the title |

## E. Already automated

Run these before a manual pass. They use fake accounts unless noted.

| Area | Where |
|------|-------|
| Login form, errors, restore, sign-out | `frontend/tests/unit`, `frontend/tests/component` |
| Browser and Electron chat, both signing in | `frontend/tests/e2e/web-chat.spec.ts`, `chat.spec.ts`, `chat-layout.spec.ts` |
| Browser login on a real database | `frontend/tests/e2e/web-auth-live.spec.ts` (`pnpm test:live ui`) |
| New chat end to end over real nodes | `backend/e2e` (`pnpm test:live backend`) |
| Nine-step side-by-side demo | `cd frontend && DEMO_PAUSE_MS=0 DEMO_SLOWMO_MS=0 pnpm demo:auth` |

Not covered by any automated test: L16 to L18 beyond unit level, N8, N11, N12, G9, G12 and X3.
