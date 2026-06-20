# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## AST Server Assets

This app expects the AST server binaries to exist under `src-tauri/resources/ast-server`, but they are not committed to this repository.

To prepare them, clone the AST server project separately, build it for the target platforms, and copy the resulting binaries into:

`frontend/src-tauri/resources/ast-server`

The main app will look for platform-specific binaries in that folder at runtime.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
