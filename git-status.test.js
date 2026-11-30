import { test } from "node:test"
import assert from "node:assert/strict"
import { fileTree, parseStatus } from "./git-status.js"

const z = (...records) => records.join("\0")

test("reads branch, upstream and ahead/behind from the branch header", () => {
  const status = parseStatus(z(
    "# branch.oid 65f1e3a",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 6ab1c2d 3e75765 src/a.ts",
  ))
  assert.equal(status.branch, "main")
  assert.equal(status.upstream, true)
  assert.deepEqual([status.ahead, status.behind], [2, 1])
  assert.deepEqual(status.files, [{ status: "M", path: "src/a.ts" }])
})

test("uses the new path for a rename and skips the origPath record", () => {
  const status = parseStatus(z(
    "# branch.head main",
    "2 R. N... 100644 100644 100644 587be6b 587be6b R100 moved-name.ts",
    "old-name.ts",
    "? out.txt",
  ))
  assert.deepEqual(status.files, [
    { status: "R", path: "moved-name.ts" },
    { status: "?", path: "out.txt" },
  ])
})

test("parses an unmerged record, which has four mode columns", () => {
  const status = parseStatus(z(
    "# branch.head (detached)",
    "u UU N... 100644 100644 100644 100644 df967b9 ba2906d 2299c37 f.txt",
  ))
  assert.equal(status.branch, "HEAD")
  assert.deepEqual(status.files, [{ status: "UU", path: "f.txt" }])
})

test("groups nested paths into directories", () => {
  const tree = fileTree([{ status: "M", path: "src/deep/a.ts" }])
  assert.deepEqual([...tree.dirs.keys()], ["src"])
  assert.deepEqual(tree.dirs.get("src").dirs.get("deep").files, [{ name: "a.ts", status: "M" }])
})
