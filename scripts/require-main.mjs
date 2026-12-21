import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("branch", "--show-current") !== "main") {
  throw new Error("mytv-live 仅允许从 main 分支发布");
}
if (git("status", "--porcelain")) {
  throw new Error("发布 mytv-live 前请先提交改动，保持工作区干净");
}
