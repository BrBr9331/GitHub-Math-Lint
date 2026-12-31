# GitHub Math Lint

Check Markdown math for constructs that GitHub's renderer mangles even though local KaTeX/MathJax previews look fine: `$` boundaries, `$$` block spacing, underscore emphasis, `\lVert` norms, backslash escapes, HTML block spacing, and more.

**Install:** search "GitHub Math Lint" in the VS Code Extensions view (extension ID: `BrBr9331.github-math-lint`), or install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=BrBr9331.github-math-lint). Standalone `.vsix` packages are attached to [Releases](https://github.com/BrBr9331/GitHub-Math-Lint/releases).

**Features**

- Inline diagnostics, whole-line highlight, overview ruler markers, status bar counter, save-time reminder
- Quick fixes (`Ctrl+.`): add spaces around `$`, add blank lines around `$$`, remove blank lines inside `$$` blocks, merge a lone `=` line back into a neighboring math line, convert `\|` to `\lVert...\rVert`, escape problem underscores, add `<br>` or split paragraphs where GitHub folds soft line breaks, remove spaces just inside `**` and fix `**` flanking around punctuation that break bold
- Verify a file against the real GitHub Markdown API
- Pure local JavaScript, no dependencies, no telemetry

---

VS Code 里几乎所有的 Markdown 预览插件（Markdown Preview Enhanced、Markdown Preview Github Styling、以及各种宣称「GitHub 风格」的插件）渲染公式时走的都是前端 KaTeX / MathJax，只要凑齐一对 `$` 就渲染。GitHub 服务端不是这套规则：`$` 紧贴中文字符、紧贴英文字母时都可能不渲染，于是本地预览看起来一切正常，推上去却是一串原始 LaTeX。

这个插件不改变预览，只在编辑器里把有风险的公式标出来，并提供一键补空格。

## 判定规则（基于 GitHub 官方 Markdown API 实测）

**边界类：**

- 开符 `$` 左边是空格或行首 —— 稳定渲染。
- 开符 `$` 左边紧贴汉字、字母、冒号、括号、引号 —— 灰区，多半失败。
- 闭符 `$` 右边紧跟英文字母或数字 —— 必定失败。
- 闭符 `$` 右边接空格、中文标点、汉字或行尾 —— 正常。
- 行内 `$$...$$` 两侧紧贴字符 —— 失败。

**强调符类：**

同一格里出现两处「前面是标点、后面也不是字母数字」的下划线时，Markdown 会把它们当成强调符吞掉，整条公式随之失效：

```markdown
$\dot{\mathbf A}_{R,x}+\dot{\mathbf A}_{T,x}$        ← 不渲染
$\dot{\mathbf A} _{R,x}+\dot{\mathbf A} _{T,x}$      ← 在 } 和 _ 之间加空格即可
```

表格单元格是各自独立的解析上下文，不同格里各有一个不会配对；块级 `$$` 不受影响。

**加粗符类：**

CommonMark 判加粗看 `**` 两侧的字符，下面三种写法都会失效：GitHub 和本地预览都会把 `**` 原样显示、文字也不加粗。

| 失效原因 | 反例 | 正例 |
|---|---|---|
| 内侧有空格 | `** $x$ 不是 $y$**：`、`**加粗 **` | `**$x$ 不是 $y$**：` |
| 前紧贴文字/符号，后紧跟标点（`$`、`（`、引号） | `⭐**$\sigma_1$ 不是 $\rho(A)$**：`、`中文**“引用”**说明` | `⭐ **$\sigma_1$ 不是 $\rho(A)$**：`、`**⭐$...$**` |
| 前是 `$`/标点，后紧跟文字 | `**$x$**是说明` | `**$x$** 是说明` |

插件会标出整段加粗，`Ctrl+.` 按原因给出「删掉 `**` 内侧的空格」「在 `**` 前加一个空格」「在 `**` 后加一个空格」；代码、公式里的 `**` 和转义的 `\*\*` 不会误报。

**块级公式类：**

`$$…$$` 必须独立成块：`$$` 单独占一行，前后各留一个空行。只要紧贴正文（哪怕只差一行空行），整段就被当成普通段落，`$$` 与内容原样显示。

```markdown
在基下的表示
$$
\alpha=1
$$
中的列向量
```

上面这段会整体变成一个段落，公式不渲染。把 `$$` 前后各加一个空行即可。

**块内 Markdown 语法类：**

GitHub 先按 Markdown 块语法把公式切开，再交给 MathJax 渲染。`$$` 块内部只要出现会被 Markdown 当成块语法的行，整块就会被截断，显示成原文甚至标题：

- 空行（块内不能有空行）；
- 只由 `=` 或 `-` 组成的行——多行矩阵推导把等号单独放一行最常见，把 `=` 接到上一行或下一行即可；
- 行首为 `# `、`>`、`- ` / `* ` / `+ ` / `1. ` / `1) `、三个反引号或 `~~~`（代码围栏）、`***` / `___` 或 HTML 块标签的行。

插件会标出这些行，并对「块内空行」和「独占一行的 `=`」提供快速修复。

**反斜杠命令类：**

GitHub 会对公式里的 ASCII 标点做 Markdown 反斜杠还原，还会过滤部分宏。这些写法在本地正常，在 GitHub 上必坏：

| 写法 | 换成 | 原因 |
| :--- | :--- | :--- |
| `\{` `\}` | `\lbrace` `\rbrace`（后跟字母时补空格） | 还原成花括号，`\left\{` 直接报 delimiter 错误 |
| `\,` `\!` | `\thinspace` `\negthinspace` | 还原成逗号、感叹号 |
| `\operatorname{X}` | `\mathrm{X}` | 宏过滤报 *macros are not allowed* |
| `\tag{}` | `\qquad\text{(编号)}` | 公式被压成一列 |
| `\hbox{}` `{\rm }` | `\text{}` `{\mathrm{}}` | plain TeX 宏被过滤 |

**范数类：**

`\|A\|_2` 里的 `\|` 会被 GitHub 还原成单竖线 `|`（本地预览仍是双竖线 `‖`），两边显示不一致。一律写 `\lVert A\rVert_2`，插件会标出并一键替换。

**列表类：**


编号条目之间只靠换行分隔时，某项里插了 `$$` 块会让后面的 `3.` 并进前一段（CommonMark 只允许 `1.` 开头的列表中断段落），表现为「3、4、5 题挤在一行」。在编号项前补一个空行即可（显示编号不变）。

**环境类：**



行内 `$...$` 里不能出现 `\begin{...}` 环境（`bmatrix`、`aligned` 等）——GitHub 的行内扫描器不认，整条公式变原文，只留 `$$` 块级能用：

```markdown
$\begin{bmatrix}a & b \\ c & d\end{bmatrix}$     ← 不渲染
$$ \begin{bmatrix}a & b \\ c & d\end{bmatrix} $$ ← 可以
```

反过来，`$$` 块放在 `<details>` 或列表项里也不渲染（见下一节）。

**折叠块类：**

`<details>` 里的 `$$…$$` 块级公式不会被渲染（行内 `$…$` 不受影响）：

```markdown
<details>
<summary>附录</summary>

$$ 这里不渲染 $$

</details>
```

改成行内 `$\displaystyle …$` 即可保留分式的显示体，或者把公式移到折叠块外面。

**换行折叠类：**

GitHub 把同一段里的普通换行当软换行，渲染成一个空格——**正文和 `>` 引用块都一样**。同一段里写了连续几行（逐句排布、小问换行、选项各占一行），推上去会挤成一行。两种规避写法：

| 写法 | 效果 | 适用 |
|---|---|---|
| 行尾加 `<br>` | 段内硬换行，间距紧凑（**默认推荐**） | 正文段落、引用块注记、列表项内换行 |
| 中间留空行（引用块内留单独一行 `>`） | 另起一段，段间距更大 | 确实要分段时 |

```markdown
共轭方向法第一步就是最速下降……<br>
牛顿法在二次函数下 $H\equiv Q$……<br>
表中的步长公式只对二次函数成立……

> 第一条注记。<br>
> 第二条注记。

> 单独成段的新注记
```

插件会标出会被折叠的行，`Ctrl+.` 提供「行尾加 `<br>`」和「拆成两段」两种修复；「修复当前文件全部问题」默认按 `<br>` 处理。代码块、`$$` 块、表格、HTML 块、标题、列表标记，以及已以 `<br>` / 两个空格 / 反斜杠结尾的行不会误报；GitHub 提示块（`> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]`）的标题行不参与折行判定，不会误报；不想检查可在设置里关掉 `githubMathLint.checkSoftBreaks`。

## 用法

打开 Markdown 文件即自动检查，有风险的公式会同时出现在四个地方：

| 位置 | 表现 |
|---|---|
| 行内 | 波浪线 + 整行浅橙色底 |
| 右侧滚动条 | 橙色刻度，长文档里能直接看到「下面还有几处」 |
| 右下角状态栏 | `⚠ 公式 3`（黄底）；点一下弹出清单，选中即跳转 |
| 保存时 | 弹一次提醒，按钮是「查看 / 不再提示」；数量没变化不重复弹 |

`Ctrl+.` 可用的快速修复：补空格、**在公式块前后补空行**、**删掉公式块内空行**、**把独占一行的 `=` 拼回相邻公式行**、把 `<details>` 里的 `$$` 改成行内 `$\displaystyle …$`、给会被 GitHub 折叠的行加 `<br>` 或拆成两段、删掉 `**` 内侧空格或修正 `**` 边界（前加/后加空格）让加粗生效。

- `Ctrl+.` → 「补空格，让 GitHub 渲染这个公式」
- 命令面板 → 「公式检查：列出当前文件的问题（可跳转）」
- 命令面板 → 「公式检查：修复当前文件全部问题」
- 命令面板 → 「公式检查：用 GitHub API 校验当前文件」，调用渲染 README 的同一套服务，逐条给出真实结果（需要联网；匿名每小时 60 次，可在设置里填 `githubMathLint.githubToken` 提到 5000 次）

## 设置

| 项 | 默认 | 说明 |
|---|---|---|
| `githubMathLint.enable` | true | 打开文件时自动检查 |
| `githubMathLint.alertOnSave` | true | 保存时弹提醒 |
| `githubMathLint.highlightLines` | true | 整行浅底 + 滚动条标记 |
| `githubMathLint.checkSoftBreaks` | true | 检查正文/引用块里会被 GitHub 折成一行的普通换行 |
| `githubMathLint.ignoreGlobs` | [] | 不检查的文件通配符 |
| `githubMathLint.githubToken` | 空 | 调用 GitHub API 校验时使用 |

## 适用范围（重要）

| 环境 | `$` 前后要空格吗 | 原因 |
|---|---|---|
| GitHub / Markdown 预览 | 左侧必须，右侧建议 | 服务端解析器按边界判定，见上 |
| LaTeX（TeXstudio、Overleaf、ctex） | 不需要 | TeX 引擎不认 Markdown，`$...$` 只看配对；但在 `$` 与汉字之间加空格会在排版里留下真实空隙，中文科技排版一般不加 |
| PowerPoint / Word 公式编辑器 | 无关 | 公式区不是 Markdown 解析器，粘贴时 `$...$` 只作为分隔符被剥离，不带也行 |

也就是说，这里的规则只对「Markdown 发到 GitHub」这一条链路成立。给论文或 PPT 用的 Markdown 草稿可以整份关掉：

- 文件头加 `<!-- github-math-lint: off -->`（前 10 行内有效）
- 或设置 `githubMathLint.ignoreGlobs: ["**/paper/**"]`
- 脚本对应 `--ignore '**/paper/**'`

## 说明

启发式规则是保守的：宁可多标，也不漏掉会被 GitHub 吞掉的公式。代码块、行内代码、`\$` 转义和货币符号（`$5 和 $10`）不会被误判。
