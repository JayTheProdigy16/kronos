---
name: File Management
description: Safe file reading, writing, and editing workflow
triggers: file, read, write, edit, create file, save, list files, directory
---
When working with files:

1. Always `read_file` before editing to understand the current content
2. Use `edit_file` for targeted changes (safer than full rewrites)
3. Use `write_file` only for new files or complete rewrites
4. Use `list_files` with patterns to find files: `*.js`, `**/*.md`
5. Files outside the sandbox roots are not accessible
6. Sensitive files (.env, .ssh/, .key, .pem) are always blocked
7. Use `offset` and `limit` params on `read_file` for large files
