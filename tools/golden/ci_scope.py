"""CI 只为明确的纯 Markdown PR 省略业务检查，其余情况保持完整验证。"""

import os
import subprocess


def docs_only(event, paths):
    """未知、空差分、工作流及非 Markdown 文件均走完整检查。"""
    return event == "pull_request" and bool(paths) and all(
        path.endswith(".md") and not path.startswith(".github/") for path in paths
    )


def main():
    event = os.environ["EVENT_NAME"]
    paths = []
    if event == "pull_request":
        base, head = os.environ["BASE_SHA"], os.environ["HEAD_SHA"]
        # 禁用重命名折叠，防止将业务文件改名为文档后漏跑；失败直接使 job 失败。
        raw = subprocess.check_output([
            "git", "diff", "--name-only", "--no-renames", "-z", f"{base}...{head}"
        ])
        paths = [path.decode("utf-8") for path in raw.split(b"\0") if path]
    result = "true" if docs_only(event, paths) else "false"
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"docs_only={result}\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write(
            "纯 Markdown PR：仅检查差分与凭证；业务检查明确跳过。\n"
            if result == "true" else "完整 CI：保留所有业务、引擎及集成检查。\n"
        )


if __name__ == "__main__":
    main()
