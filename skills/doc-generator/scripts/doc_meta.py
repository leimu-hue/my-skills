#!/usr/bin/env python3
"""doc-generator 文档元信息采集脚本。

一次输出生成文档所需的全部元信息（作者、日期、版本号、最近提交记录），
规则与 SKILL.md 的"版本管理/元信息获取"保持一致，仅使用 Python 标准库。

用法:
    python doc_meta.py [项目目录] [--log N]     # Windows
    python3 doc_meta.py [项目目录] [--log N]    # Linux/macOS

输出示例 (JSON):
    {
      "author": "zhangsan",
      "date": "2026-06-04",
      "version": "1.26.604.153",
      "git": {
        "isRepo": true,
        "commitCount": 153,
        "recentCommits": ["abc1234 - feat: xxx (zhangsan, 2 days ago)"]
      }
    }
"""

import argparse
import getpass
import json
import os
import subprocess
import sys
from datetime import datetime


def run_git(args, cwd):
    """执行 git 子命令并返回 stdout（strip 后），失败返回 None。"""
    try:
        result = subprocess.run(
            ["git"] + args,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        if result.returncode == 0:
            return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def get_author(project_dir):
    """作者三级优先级：当前用户 -> Git 提交作者 -> 置空。"""
    try:
        author = (getpass.getuser() or "").strip()
    except Exception:
        author = ""
    if author:
        return author
    git_author = run_git(["log", "-1", "--format=%an"], project_dir)
    return git_author or ""


def get_version(now, is_repo, commit_count):
    """版本号规则：1.{yy}.{Mdd}.{git提交次数}；无 Git 时 1.{yy}.{Mdd}.{hmm}。

    {yy} 年份后两位；{Mdd} 月份不补零+日期补零；{hmm} 小时不补零+分钟补零。
    """
    yy = now.strftime("%y")
    mdd = f"{now.month}{now.day:02d}"
    if is_repo:
        return f"1.{yy}.{mdd}.{commit_count}"
    return f"1.{yy}.{mdd}.{now.hour}{now.minute:02d}"


def main():
    parser = argparse.ArgumentParser(description="采集文档生成所需的元信息（JSON 输出）")
    parser.add_argument("project_dir", nargs="?", default=".", help="目标项目目录（默认当前目录）")
    parser.add_argument("--log", type=int, default=5, help="最近提交记录条数（默认 5，0 表示不提取）")
    args = parser.parse_args()

    project_dir = os.path.abspath(args.project_dir)
    now = datetime.now()

    commit_count_raw = run_git(["rev-list", "--count", "HEAD"], project_dir)
    is_repo = commit_count_raw is not None and commit_count_raw.isdigit()
    commit_count = int(commit_count_raw) if is_repo else None

    recent_commits = []
    if is_repo and args.log > 0:
        log = run_git(
            ["log", f"-{args.log}", "--pretty=format:%h - %s (%an, %ar)", "--date=short"],
            project_dir,
        )
        if log:
            recent_commits = log.splitlines()

    output = {
        "author": get_author(project_dir),
        "date": now.strftime("%Y-%m-%d"),
        "version": get_version(now, is_repo, commit_count),
        "git": {
            "isRepo": is_repo,
            "commitCount": commit_count,
            "recentCommits": recent_commits,
        },
    }
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.exit(main())
