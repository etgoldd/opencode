# Run OpenCode from this checkout

On Linux x86-64 with Bash, Node.js and npm, run these commands from the
checkout you want to use as your default. For the Gamemaker installation:

```bash
cd ~/repos/Gamemaker/opencode
./script/local/install-bun.sh
./script/local/install-dependencies.sh
./script/local/install-launcher.sh
export PATH="$HOME/.local/bin:$PATH"
./script/local/verify.sh
```

The first script installs the Bun version pinned in package.json under
node_modules/.local-bun. The second installs locked dependencies with
lifecycle scripts disabled. Rerun both after deleting node_modules.

The third installs ~/.local/bin/opencode and a startup module under
~/.local/lib/opencode-gamemaker. Both CLI and server load OpenTUI before
loading the application. Rerun this step if you move the checkout.
The launcher preserves your working directory and forwards all arguments.

The last script checks the active command and checkout, prints the version,
and opens a standalone TUI in /tmp. Quit with Ctrl+C twice. You can then
run `opencode` from any project. If ~/.local/bin isn't already on PATH in
new terminals, add the export line above to your shell profile.

This setup is per user. It leaves API keys and other checkouts alone.
