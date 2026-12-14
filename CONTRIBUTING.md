# Contributing

Thank you for helping. Marshal guards real repositories, so every change comes with its tests.

1. **Open an issue first** for anything larger than a small fix, so the approach is agreed before
   you build it.
2. **Change the source, never a rendered copy.** Guards, scripts and skills live in `assets/` at
   their destination paths; the policy and workflow text in `blocks/`; what each tool gets in
   `lib/model.js`, `catalog/` and `adapters/`. [docs/REFERENCE.md](docs/REFERENCE.md) says which file
   does what.
3. **Test it.** `npm test` runs every suite. A change to a guard needs a case in its own suite, and
   a case in `test/mutation.test.js` that breaks the guard on purpose and requires that suite to go
   red. A change to what the generator writes updates the golden copies:
   `npm run golden:update`, then review the diff under `test/golden/`.
4. **Check both surfaces.** Say in the pull request how the change behaves in the terminal and in
   the Claude desktop app, or that it has no surface impact (the template asks).
5. **Write plainly.** English, short sentences, no em dashes, and no AI attribution lines
   (`Co-Authored-By:` and the like) in commits.

Pull requests go to `main`; CI runs the same suites on Linux. Please also run them on Windows when a
change touches shells, paths or line endings.
