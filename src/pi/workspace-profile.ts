/** Pinned resource capacities for the reviewed ordinary-engineering SWE-rebench
 * tasks whose Git trees contain only regular files. Source sizes come from the
 * exact upstream commit/tree audit; execution resources come from their pinned
 * task.toml. No arbitrary repository can opt into these profiles. */
export interface ReviewedWorkspaceProfile {
  readonly taskId: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  readonly files: number;
  readonly bytes: number;
  readonly maxBlobBytes: number;
  readonly memoryMb: number;
  readonly storageMb: number;
  readonly cpus: number;
  readonly image: string;
}
const profiles: readonly ReviewedWorkspaceProfile[] = Object.freeze([
  {
    "taskId": "ArcadeData__arcadedb-4411",
    "image": "docker.io/swerebenchv2/arcadedata__arcadedb-4411:v0.3.0@sha256:03f402532cf75bbb8f145d0d72468e41359f7a3dc2d59badb019d42f75f5f1ee",
    "baseCommit": "7149cfc1369df9b2cf3987e036e79f60cb004c96",
    "baseTree": "a68066895e3801dba4834566d9980f28a0a32d0f",
    "files": 3993,
    "bytes": 36084043,
    "maxBlobBytes": 708440,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  },
  {
    "taskId": "ludo-technologies__pyscn-500",
    "image": "docker.io/swerebenchv2/ludo-technologies__pyscn-500:v0.3.0@sha256:2f3af1ce96b7bb10a445f0b7aeb8eaeddf04c24861a8f28a8db7aea701995bf0",
    "baseCommit": "da2236d79042a50fae7f8549791f871fe22af140",
    "baseTree": "679434da0ed30b0b78ac3a54402e8c74ad5a7366",
    "files": 636,
    "bytes": 4625849,
    "maxBlobBytes": 144686,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  },
  {
    "taskId": "mikro-orm__mikro-orm-7799",
    "image": "docker.io/swerebenchv2/mikro-orm__mikro-orm-7799:v0.3.2@sha256:1d4a76461e6fe19f00fbfbfb21306b48ae9a6b4ba906f9833cd023e8ee26861c",
    "baseCommit": "184cfde5c581e31379b69a391c3af80baeb2428e",
    "baseTree": "bc2adb81d6b71e4b471534a683eacf6494e0d8a0",
    "files": 2663,
    "bytes": 208683821,
    "maxBlobBytes": 73562934,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  },
  {
    "taskId": "mui__base-ui-4903",
    "image": "docker.io/swerebenchv2/mui__base-ui-4903:v0.3.2@sha256:77c1911e289486d34b82d93584eac12d137808a172ba0f492ee953dfb0abd15b",
    "baseCommit": "37fb6da5d8ea2147386d6a6936eceac37ab8b515",
    "baseTree": "6dbfa47b61f506a9d1ed6810d97b92c5e8a7c809",
    "files": 2515,
    "bytes": 13087663,
    "maxBlobBytes": 735487,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  },
  {
    "taskId": "openrewrite__rewrite-7784",
    "image": "docker.io/swerebenchv2/openrewrite__rewrite-7784:v0.3.2@sha256:d28ea52754a527b953580d46880c02b2057820dd666a75d9c16e380ddccd59a2",
    "baseCommit": "2d625133cc0797cf91dca8dca5dfd70400bf5cfe",
    "baseTree": "f15f8615ea2e3387e6a7fbd8be4a0dd2e3e08417",
    "files": 4568,
    "bytes": 70026976,
    "maxBlobBytes": 11176191,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  },
  {
    "taskId": "vuejs__core-14877",
    "image": "docker.io/swerebenchv2/vuejs__core-14877:v0.3.2@sha256:5fc710776cd94bcc42d7b01d2d5914ec8c8adc793c4dcc1c1c6eae4c4b41ff24",
    "baseCommit": "bbdf86dcc6e3a8108c6313484ddfb52019b3e0e8",
    "baseTree": "fca907eb476178a4419f233133cd8cea3bf4241d",
    "files": 703,
    "bytes": 6163935,
    "maxBlobBytes": 267800,
    "memoryMb": 4096,
    "storageMb": 10240,
    "cpus": 1
  }
].map(row => Object.freeze(row)));
export function reviewedWorkspaceProfile(baseCommit: string, baseTree: string): ReviewedWorkspaceProfile | undefined {
  return profiles.find(row => row.baseCommit === baseCommit && row.baseTree === baseTree);
}
export function reviewedWorkspaceProfileByTask(taskId: string, baseCommit: string): ReviewedWorkspaceProfile | undefined {
  return profiles.find(row => row.taskId === taskId && row.baseCommit === baseCommit);
}
