# Working together on GitHub

## One-time setup

1. **Create the repo.** One of you runs, from inside this folder:
   ```bash
   git init
   git add .
   git commit -m "Initial scaffold"
   ```
   Then create an empty repository on github.com (no README/gitignore —
   we already have them), and push:
   ```bash
   git remote add origin https://github.com/<username>/tailor-app.git
   git branch -M main
   git push -u origin main
   ```

2. **Add your friend as a collaborator.**
   Repo page → Settings → Collaborators → Add people → enter their GitHub
   username or the email tied to their GitHub account. They accept the
   invite by email or on github.com.

   If you'd rather set this up as a small team/org (useful if you add more
   repos later — backend, design assets, etc.), create a free GitHub
   Organization instead and add your friend as a member there.

3. **Branch protection (recommended even with 2 people).**
   Settings → Branches → add a rule for `main` → require a pull request
   before merging. This stops accidental direct pushes from breaking the
   app either of you is running locally.

## Day-to-day workflow

- Never commit straight to `main`. Create a branch per feature:
  ```bash
  git checkout -b feature/measurement-history-screen
  ```
- Commit small, working changes with clear messages.
- Push the branch and open a Pull Request on GitHub:
  ```bash
  git push -u origin feature/measurement-history-screen
  ```
- The other person reviews the PR (or just glances at the diff) and merges.
  This keeps you both aware of what changed and avoids merge conflicts from
  two people editing the same files blind.
- Pull `main` before starting new work each session:
  ```bash
  git checkout main
  git pull
  ```

## Keeping track of tasks

Use the **Issues** tab (free, built into every repo) to log features/bugs,
and optionally a **Projects** board (Kanban-style) to see what's in
progress vs. done. This avoids losing track of "who's doing what" over
chat messages.

## Secrets

Once you add a backend (API keys, database URL, etc.), never commit them
directly. Put them in a `.env` file (already listed in `.gitignore`) and
share the values with your friend privately (e.g. a password manager),
not through Git.
