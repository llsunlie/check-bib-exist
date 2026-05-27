# BibTeX 文献存在性批量查询

批量查询 `.bib` 文件中文献是否存在于 Google Scholar，输出 JSON 报告。

## 安装依赖

```bash
pip install bibtexparser scholarly
```

## 使用

```bash
python check_bib.py <bib文件路径> -o <输出json路径>
```

**示例：**

```bash
python check_bib.py ref.bib -o results.json
```

## 触发 CAPTCHA 怎么办

如果 Google Scholar 触发反爬验证，脚本会记录当前进度并停止。

1. 在**同一网络**的浏览器打开 https://scholar.google.com 完成人机验证
2. 重新运行相同命令，脚本会自动从断点继续（已查询完的不会重复）

```bash
python check_bib.py ref.bib -o results.json
```

## 断点续跑

如果查询中途中断（网络问题、CAPTCHA 等），直接重新运行相同命令即可。已成功查询（`found` 或 `not_found`）的条目会自动跳过，从断点继续。

```bash
# 中断后重新运行，已有结果不会丢失
python check_bib.py ref.bib -o results.json
```

## 输出格式

```json
{
  "summary": {
    "total": 131,
    "found": 100,
    "not_found": 26,
    "error": 5,
    "query_time": "2026-05-27T22:30:00"
  },
  "results": [
    {
      "bib_key": "10.1371/journal.pone.0281282",
      "query": "Lehdonvirta The future of unpaid work 2023",
      "status": "found",
      "scholar_result": {
        "title": "The future(s) of unpaid work...",
        "author": ["Vili Lehdonvirta", "..."],
        "year": 2023,
        "url": "https://scholar.google.com/...",
        "num_citations": 42
      }
    },
    {
      "bib_key": "xxx",
      "query": "...",
      "status": "not_found",
      "reason": "no matching result in top 3"
    }
  ]
}
```

每条结果有三种状态：
- `found` — 在 Google Scholar 中找到匹配文献
- `not_found` — 未找到匹配结果
- `error` — 查询出错（CAPTCHA、网络超时等）

## 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `bib_file` | BibTeX 文件路径（必填） | — |
| `-o`, `--output` | 输出 JSON 文件路径 | `results.json` |

## 查询策略

- 用第一作者姓氏 + 标题 + 年份组合搜索
- 取前 3 条 Scholar 结果，标题和年份同时匹配才认定为 `found`
- 每条查询间隔 20–40 秒随机延迟，避免触发反爬
- 失败自动重试 3 次
- 遇到 CAPTCHA 等待 5 分钟后继续

## 运行耗时

131 条文献预计约 **40–60 分钟**。
