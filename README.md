# GMAT Review · GMAT 错题本

把一道错题的截图粘贴到网页，下次复习时重新计时作答。提交后再看答案、解析和笔记，系统根据作答记录和自评安排下一次练习。

A local-first GMAT review app with screenshot OCR, timed practice and FSRS scheduling. Chinese interface, English practice materials. The included examples are original.

![使用五道自拟样题的今日复习页](docs/review.png)

## 快速开始

以下步骤适用于 macOS，需要 Git、Python 3.11 或更新版本，以及带英文识别数据的 Tesseract。前端直接使用仓库中的静态文件。日常运行无需 Node.js 或 AI 账号。

```sh
git clone https://github.com/Chi-KDB/gmat-review.git
cd gmat-review
brew install tesseract
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m gmat_review serve
```

打开 [http://localhost:8765](http://localhost:8765/)。终端按 `Ctrl+C` 停止服务。下次在项目目录运行 `.venv/bin/python -m gmat_review serve`。如端口已被占用，可在命令末尾加 `--port 8766`。

### 先试五道自拟题

打开 [导入记录里的自拟样例](http://localhost:8765/#/imports?scope=sample)，点击「导入自拟样例」。回到 [样例首页](http://localhost:8765/#/?scope=sample)，点击「开始复习」。样例和个人题目分开显示。

## 用自己的截图练习

1. **粘贴截图**。在首页按 ⌘V，或拖入图片。截图请保留完整题干、选项、材料和答题反馈。信息齐全的单选题会自动入库，遇到缺项可在「导入记录」核实。
2. **计时重做**。首页每组最多 10 题，先练到期题。也可以在错题库按题型和错因选题。阅读理解默认每题 4 分钟，作答前隐藏答案和解析。
3. **按需复盘**。答对但没把握时可以标记「蒙对」。系统会据此更新下一次复习时间。笔记和错因可稍后补充。

![阅读理解分栏作答页，自拟文章和问题](docs/practice.png)

可练习 Quant、Verbal 和 DI 的单选题。多选和多空题暂存待处理。识别效果会受截图清晰度和排版影响，公式、图表及答案反馈尤其值得核对。

## 数据和隐私

- 题目、原图和作答保存在本机 `data/review.sqlite3`。未完成的练习和部分偏好存放在当前浏览器。备份数据库时请将快照视为私人资料。
- 默认仅在本机运行。可选的局域网模式使用明文 HTTP，仅适合可信网络。请勿将服务直接暴露到公网。
- Antigravity 解析和外部 OCR 默认关闭。开启后，相关题目内容或截图可能发送给所选服务。详见[使用指南](docs/guide.md)。
- 本项目为独立学习工具，与 GMAC 无隶属关系。仓库只提供自拟样例。请只导入有权使用的材料，提交问题或补丁时请使用自拟题复现。

## 使用与开发

- [详细指南](docs/guide.md)涵盖错题筛选、键盘快捷键、FSRS、手机访问、Obsidian、可选 AI、备份恢复和测试。
- [CLI、草稿格式和本机 API](docs/api.md)说明怎样批量导入、核对和读取题目。
- 可用 `python -m unittest discover -s tests -v` 运行 Python 测试。部分截图测试使用 macOS 系统字体。浏览器回归使用临时数据库，AI 测试使用模拟 CLI。

## 许可证

项目代码采用 [MIT 许可证](LICENSE)。随附的 [KaTeX](web/vendor/KaTeX-LICENSE.txt) 与 [ts-fsrs](web/vendor/ts-fsrs-LICENSE.txt) 保留各自的 MIT 许可证。
