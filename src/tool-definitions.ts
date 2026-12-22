import type {OllamaTool} from "./ollama.js";

export const TOOLS = [
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a text file from the IntelliJ workspace. Use absolute paths.",
            parameters: {
                type: "object",
                required: ["path"],
                properties: {path: {type: "string"}, line: {type: "integer"}, limit: {type: "integer"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "write_file",
            description: "Create or replace a text file in the IntelliJ workspace. Use absolute paths. Prefer edit_file for small changes to existing files.",
            parameters: {
                type: "object",
                required: ["path", "content"],
                properties: {path: {type: "string"}, content: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "edit_file",
            description: "Apply a targeted edit to an existing file. Provide the exact old_string to find and the new_string to replace it with. old_string must match exactly (including whitespace and indentation). Prefer this over write_file when modifying existing files — it uses fewer tokens and avoids accidental changes.",
            parameters: {
                type: "object",
                required: ["path", "old_string", "new_string"],
                properties: {
                    path: {type: "string"},
                    old_string: {
                        type: "string",
                        description: "The exact text to find and replace (must match file content exactly)"
                    },
                    new_string: {type: "string", description: "The replacement text"},
                    all: {
                        type: "boolean",
                        description: "If true, replace all occurrences. Default: false (error if multiple matches)."
                    }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "run_command",
            description: "Run a shell command in the IntelliJ workspace. Use for builds, tests, git, grep/rg, package managers, and other development tasks.",
            parameters: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {type: "string"},
                    args: {type: "array", items: {type: "string"}},
                    cwd: {type: "string"}
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "add_url",
            description: "Add a new Ollama server URL to the saved list. The URL will be normalized (http:// prepended if no scheme). After adding, it becomes the active URL.",
            parameters: {
                type: "object",
                required: ["url"],
                properties: {url: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "remove_url",
            description: "Remove an Ollama server URL from the saved list. Cannot remove the last URL. If the removed URL was active, the first remaining URL becomes active.",
            parameters: {
                type: "object",
                required: ["url"],
                properties: {url: {type: "string"}}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "list_urls",
            description: "List all saved Ollama server URLs and show which one is currently active.",
            parameters: {
                type: "object",
                properties: {}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "list_directory",
            description: "List files and subdirectories in a directory. Use absolute paths. Returns file names with / for directories.",
            parameters: {
                type: "object",
                required: ["path"],
                properties: {
                    path: {type: "string", description: "Absolute path to the directory to list"},
                    pattern: {
                        type: "string",
                        description: "Optional glob pattern to filter results, e.g. '*.ts' or '**/*.java'"
                    }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_files",
            description: "Find files by name pattern in the workspace. Returns matching file paths. Use glob patterns like '**/*.ts' or 'src/**/*.java'.",
            parameters: {
                type: "object",
                required: ["pattern"],
                properties: {
                    pattern: {
                        type: "string",
                        description: "Glob pattern to match files, e.g. '**/*.ts' or 'src/**/test*'"
                    }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_content",
            description: "Search for text content across files in the workspace. Returns matching lines with file paths and line numbers.",
            parameters: {
                type: "object",
                required: ["query"],
                properties: {
                    query: {type: "string", description: "Text or regex pattern to search for"},
                    path: {type: "string", description: "Optional directory to search within (absolute path)"},
                    pattern: {type: "string", description: "Optional file pattern filter, e.g. '*.ts' or '*.java'"}
                }
            }
        }
    }
] as const satisfies OllamaTool[];

export type ToolName = typeof TOOLS[number]["function"]["name"];
