/**
 * dsh-token-fee — 浏览器半。
 *
 * 手写的 `__ModuleLoader__` 包（无构建步骤），提供三处界面：
 *   1. 输入框下方的费用胶囊：显示当前会话花费（精确到分）、当前正在使用的模型
 *      的计费模式（统一 / 峰谷），峰谷时再给出当前时段与切换到下一时段的剩余时间；
 *   2. 胶囊弹出的面板：「费用明细」按供应商/模型列出缓存未命中、缓存命中、
 *      缓存写入与输出的 token 数与金额，「价格设置」就地编辑价目表；
 *   3. dsh 设置中的「Token 费用」页：同一套价格与峰谷规则编辑器。
 *
 * 会话用量来自 host 半注册的 `tokenFee` 投影；价目表来自 host 半的回环端点。
 * 金额在浏览器侧换算，因此改价格立即生效，无需重启 dsh。
 */

window.__ModuleLoader__.load({
	id: "@lantiosity/dsh-token-fee",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const react = require("react");
		const jsxRuntime = require("react/jsx-runtime");
		const reactDom = require("react-dom");
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		const { jsx, jsxs } = jsxRuntime;
		const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } = react;
		const { createPortal } = reactDom;
		const { Menu, Button } = primitives;

		/**
		 * 按可用性取一个官方图标组件。
		 *
		 * 图标命名换过一次口径：0.1.5-rc.1 至 0.1.6-alpha.2 把尺寸写进名字
		 * （`IconDatabaseOutline16`、`IconChevronDownOutline14`），0.1.7-rc.1 改成
		 * 写字重（`IconDatabaseOutlineRegular`/`Medium`）。两套名字都试，先取与旧
		 * 命名观感一致的字重档。
		 * @param names - 候选导出名，按优先级排列。
		 * @returns 图标组件，都取不到时为 null。
		 */
		function pickIcon(...names) {
			for (const name of names) {
				const candidate = primitives[name];
				if (candidate !== undefined && candidate !== null) return candidate;
			}
			return null;
		}

		const IconDatabase = pickIcon("IconDatabaseOutline16", "IconDatabaseOutlineRegular", "IconDatabaseOutlineMedium");
		const IconChevronDown = pickIcon("IconChevronDownOutline14", "IconChevronDownOutlineRegular", "IconChevronDownOutlineMedium");

		/**
		 * 渲染一个可选图标。
		 *
		 * 图标取不到时什么也不画。拿 `undefined` 当组件交给 React 会抛
		 * 「Element type is invalid」，那会炸掉整个 occupant——整枚胶囊连同面板
		 * 一起消失，而实际缺的只是一个装饰性图标。
		 * @param component - `pickIcon` 的结果。
		 * @returns 图标元素或 null。
		 */
		function icon(component) {
			return component === null ? null : el(component, null);
		}

		/**
		 * 统一的元素构造器。
		 *
		 * `jsxs` 要求 children 是数组，且 `key` 必须作为独立实参传入而不是混在
		 * props 里展开——这两条都是 React 开发模式会报警的约束。没有子节点时
		 * 完全省略 `children`，否则 `<input>` 这类自闭合标签会渲染失败。
		 */
		function el(type, props, ...children) {
			const { key, ...rest } = props === null || props === undefined ? {} : props;
			const elementProps = children.length === 0 ? rest : { ...rest, children };
			return key === undefined ? jsxs(type, elementProps) : jsxs(type, elementProps, key);
		}

		//#region css
		const css = [
			// pill 行与官方 StatsPills 的 .root 逐项同规格：同样的居中、间距与
			// 13/20 次级文本档，且**不写自身宽度与内距**——0.1.6-alpha.2 起
			// composer dock 是一行 flex（InputBar.module.css 的
			// `.dock{display:flex;align-items:center;justify-content:center;
			// gap:12px;padding-top:4px}`），slot 的每个 occupant 都是它的直接
			// 子项，间距、居中与上边距由 dock 统一负责。
			//
			// 曾写过 `width:100%` 与 `padding:4px calc(...+16px) 0`：那是照着
			// 0.1.6-alpha.1 的纵向 dock 写的，在横向 dock 里会吃掉整行剩余宽度，
			// 把官方统计胶囊与上下文表盘挤到两端。
			".tf_root{display:flex;justify-content:center;gap:12px;min-width:0;max-width:100%;box-sizing:border-box;align-self:stretch;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}",
			// 胶囊本体逐项对齐官方 .pill：1px 8px 内距、24px 圆角、透明底、
			// 三级文本色、14px 图标、tabular-nums。
			".tf_pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:24px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}",
			".tf_pill svg{width:14px;height:14px;flex:none}",
			".tf_pill:hover,.tf_pill[data-active]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".tf_pill[data-unpriced]{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-tertiary))}",
			// 金额沿用胶囊自身的字色与字重，不额外加粗提色，否则会在同排中显得突兀。
			".tf_amount{min-width:0;overflow:hidden;text-overflow:ellipsis}",
			// 金额与后面几段同处一个 flex 子项，分隔符只吃自己的左右外边距。
			//
			// 官方 StatsPills 把 `·` 放在 `.label` 内部（同一个 flex 子项），因此
			// 两段之间只有 `margin:0 6px`；若把分隔符做成 `.tf_pill` 的直接子项，
			// 两侧还会各多付一次 `gap:6px`，同一个点从约 15px 撑到约 27px。
			".tf_text{display:flex;align-items:center;min-width:0}",
			// 分隔符**不设字色**：官方的 `.sep` 指向 `--dsw-alias-separator-primary`，
			// 而该 token 在 DSH 里从未定义，声明在计算值阶段失效后 color 继承胶囊
			// 自身（静止 label-tertiary、悬停 label-secondary）。照抄这个结果就是
			// 不写 color——写死任一个 token 都会让点不再跟随悬停，也会比官方更淡。
			".tf_sep{margin:0 6px}",
			// 计费模式、当前时段与剩余时间沿用胶囊自身的字色，只保证不折行；
			// 倒计时另外用等宽数字，否则每秒重排会让整行胶囊抖动。三者都可缩，
			// 这样整行宽度不够时由它们退让，而不是把胶囊撑出 composer。
			".tf_mode,.tf_tariff,.tf_countdown{white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}",
			".tf_countdown{font-variant-numeric:tabular-nums}",
			// 面板用官方 stat-dialog 的皮肤：菜单底色 + 12px 圆角 + prominent 投影，
			// 与内置「轮次/速度」「token 用量」胶囊展开后的观感一致。
			//
			// 0.1.7-alpha.1 起 `--dsw-specific-menu` 从**不透明**的
			// `var(--dsw-alias-bg-layer-3)` 变成了半透明（深色 0.5 / 浅色 0.58），
			// 官方契约是「绘制该底色的高层级表面同时应用
			// `backdrop-filter: var(--dsw-menu-backdrop-filter)`」（blur(40px)
			// saturate(150%)）。只画底色不加模糊，面板就是一层能看穿页面的玻璃。
			//
			// 0.1.6-alpha.2 及更早没有 `--dsw-menu-backdrop-filter`，此时该声明在
			// 计算值阶段失效，`backdrop-filter` 回到初始值 none——正是需要的降级，
			// 因为那边的底色本就不透明。因此这里不需要版本判断。
			//
			// 宽度按标签页给：明细只有合计与几张卡片，撑到价格设置的宽度会显得空；
			// 价格设置有四列单价表与操作按钮，需要更宽。
			// 价格设置那档取 440px：规则编辑器里高峰星期已独占一行，剩下的下限是
			// 四列单价表（约 380px），因此这里留了余量而不是贴着下限。
			".tf_panel{position:fixed;z-index:1100;box-sizing:border-box;display:flex;flex-direction:column;max-height:min(74vh,680px);padding:0;border:0;border-radius:12px;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:default;overflow:hidden}",
			".tf_panel[data-tab=detail]{width:max-content;min-width:min(320px,calc(100vw - 24px));max-width:min(420px,calc(100vw - 24px))}",
			".tf_panel[data-tab=pricing]{width:min(440px,calc(100vw - 24px))}",
			".tf_panelHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;min-height:42px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l2)}",
			".tf_panelTitle{display:inline-flex;align-items:center;gap:7px;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:20px}",
			".tf_panelActions{display:inline-flex;align-items:center;gap:2px}",
			".tf_tabs{display:flex;gap:2px;flex:none;padding:6px 10px 0}",
			".tf_tab{border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;padding:4px 9px;border-radius:7px;cursor:pointer}",
			".tf_tab:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".tf_tab[data-active]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:500}",
			".tf_body{flex:1;min-height:0;overflow-y:auto;padding:10px 14px 14px}",
			".tf_iconButton{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:14px;cursor:pointer}",
			".tf_iconButton:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".tf_total{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:9px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-interactive-bg-hover)}",
			".tf_totalLabel{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".tf_totalValue{color:var(--dsw-alias-label-primary);font-size:20px;font-weight:600;line-height:26px;font-variant-numeric:tabular-nums}",
			".tf_totalExact{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}",
			".tf_group{margin-top:12px}",
			".tf_groupHead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:5px}",
			".tf_groupName{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:18px}",
			".tf_groupMeta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}",
			".tf_card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;margin-bottom:6px}",
			// 模型卡片的表头是一个整宽按钮（折叠是交互，得能键盘触发），
			// 默认只露出「模型 · 总 token · 费用」，分桶明细在展开后才出现。
			// 纵向居中而不是 baseline：箭头是图标，inline-flex 参与基线对齐时以底边
			// 作基线，会把整行撑高、文字看着偏上。
			".tf_cardToggle{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;padding:0;border:none;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left}",
			".tf_cardToggle:hover .tf_model{color:var(--dsw-alias-brand-primary)}",
			".tf_cardToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}",
			".tf_cardCaret{display:flex;align-items:center;flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .12s ease}",
			".tf_cardCaret[data-collapsed]{transform:rotate(-90deg)}",
			".tf_cardTokens{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}",
			// 模型名占满中间并把金额推到最右：金额贴边成一列，扫读时才对得齐。
			".tf_model{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}",
			".tf_cardAmount{flex:none;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:18px;font-variant-numeric:tabular-nums;white-space:nowrap}",
			".tf_cardAmount[data-unpriced]{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-tertiary));font-weight:500}",
			".tf_rows{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:2px 10px;font-size:11px;line-height:17px;font-variant-numeric:tabular-nums}",
			".tf_priceTable{display:grid;grid-template-columns:auto repeat(4,minmax(0,1fr));gap:2px 10px;font-size:11px;line-height:17px;font-variant-numeric:tabular-nums}",
			".tf_priceHead{color:var(--dsw-alias-label-tertiary);text-align:right;white-space:nowrap}",
			".tf_priceRowLabel{color:var(--dsw-alias-label-tertiary);white-space:nowrap;padding-right:2px}",
			".tf_priceValue{color:var(--dsw-alias-label-secondary);text-align:right;white-space:nowrap}",
			".tf_rowLabel{color:var(--dsw-alias-label-tertiary);white-space:nowrap}",
			".tf_rowTokens{color:var(--dsw-alias-label-secondary);text-align:right;white-space:nowrap}",
			".tf_rowCost{color:var(--dsw-alias-label-secondary);text-align:right;white-space:nowrap;min-width:64px}",
			// 徽章行只在真有徽章时才渲染（空的 inline-flex 会生成行盒，把折叠卡片底部撑出一块空白）。
			".tf_badges{display:flex;gap:4px;flex-wrap:wrap;margin-top:6px}",
			".tf_badge{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:16px}",
			".tf_badge[data-warn]{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}",
			".tf_note{margin:8px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:17px}",
			".tf_error{margin:8px 0 0;padding:7px 9px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:17px;word-break:break-word}",
			// 非法输入被归零后的提示：警示色而非报错色，因为保存本身已经成功。
			// 底色沿用官方 Tag 的警示面写法（state-warn-primary 12% 混色）。
			".tf_warn{margin:8px 0 0;padding:7px 9px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-secondary));font-size:11px;line-height:17px;word-break:break-word}",
			".tf_empty{margin:10px 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".tf_section{margin-top:14px}",
			".tf_sectionHead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}",
			".tf_sectionTitle{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:18px}",
			".tf_sectionHint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;margin:0 0 6px}",
			".tf_field{display:flex;flex-direction:column;gap:3px;min-width:0}",
			".tf_fieldLabel{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:15px}",
			// 表单控件沿用官方 ConfigField / settings-form 的配方：0.5px 发丝描边
			// （border-l4）、8px 圆角、层级底色（bg-layer-3）、聚焦换成品牌色描边、
			// 非法值换错误色；高度取官方紧凑档（Button.sm 的 28px），与按钮同高。
			//
			// 此前是 1px border-l2 + 7px 圆角 + bg-overlay，聚焦只把描边从 l2 换成
			// l1——那是一圈「稍深一点的灰边」，而 DSH 其余控件都是 0.5px 发丝描边
			// 加对焦时的品牌色，因此面板里的输入框看着比别处重、对焦时又几乎没反应。
			".tf_input,.tf_select{box-sizing:border-box;width:100%;min-width:0;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px}",
			".tf_input:focus,.tf_select:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			// 非法值用官方的 `aria-invalid`（ConfigField 与 settings-form 都以此着色），
			// 而不是自造的 data 属性。
			".tf_input[aria-invalid='true'],.tf_select[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".tf_grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}",
			// provider / model 两列与下一行的「币种 / 峰谷规则」直接共用 `.tf_grid2`：
			// 两行用同一个类，对齐由结构保证，不靠两处数值凑巧相同。曾经为收窄而
			// 单独加过一个带固定像素或带空列的专用网格，结果要么容器一变窄就溢出、
			// 要么与下一行错位。
			// 但轨道的宽度不等于子项最终宽度：官方 `Menu` 把 anchor 包在
			// `display:inline-flex` 的 `.root` 里，那个包装是收缩定尺的，`min-width`
			// 默认 `auto`，会以自身内容的 min-content 作下限，于是内容偏宽的字段
			// 能越过自己的轨道、盖到相邻字段上（实测 provider 153px 而 model 撑到
			// 227px，两个框看起来叠在一起，间距也没了）。
			// 关键是要给它一个**确定宽度**：只写 `max-width:100%` 压不住——`min-width`
			// 的内容下限优先于 `max-width`，实测仍然膨胀；补上 `width:100%` 之后两列
			// 才真正等于轨道宽度。标签是行内元素、`width` 对它无效，排除掉更清楚。
			".tf_field > *:not(.tf_fieldLabel){width:100%;min-width:0;max-width:100%}",
			".tf_grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}",
			// 搜索单价编辑行：提供方 · 单价 · 币种 · 操作按钮。
			".tf_searchPriceRow{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,0.8fr) minmax(0,0.5fr) auto;gap:6px;align-items:end;margin-top:8px}",
			".tf_searchPriceName{color:var(--dsw-alias-label-primary);font-size:12px;line-height:28px;word-break:break-all}",
			".tf_checkRow{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer;user-select:none}",
			".tf_days{display:flex;gap:3px;flex-wrap:wrap}",
			// 星期按钮与输入框同一套描边与圆角；选中态沿用官方 Menu 选中行的浅底。
			".tf_day{box-sizing:border-box;width:28px;height:28px;padding:0;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;cursor:pointer}",
			".tf_day:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".tf_day[data-active]{border-color:transparent;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:600}",
			".tf_day:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}",
			".tf_windows{display:flex;flex-direction:column;gap:5px}",
			// 时与分各占一个窄框：整条 `HH:MM` 用一个框收，框宽会远大于内容。
			".tf_window{display:flex;align-items:center;gap:4px}",
			".tf_clock{box-sizing:border-box;width:38px;height:28px;padding:0;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;text-align:center;font-variant-numeric:tabular-nums}",
			".tf_clock:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".tf_clock[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".tf_clockSep{color:var(--dsw-alias-label-tertiary);font-size:12px}",
			".tf_windowDash{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0 2px}",
			".tf_windowHint{color:var(--dsw-alias-state-error-primary);font-size:10px;line-height:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".tf_entryHead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:6px}",
			".tf_entryName{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:18px;word-break:break-all}",
			".tf_entryScope{color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:15px}",
			// 规则名就地可改：与条目表单里的输入框同规格，但更窄，因为名字短。
			".tf_ruleName{box-sizing:border-box;flex:1;min-width:0;max-width:240px;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:600;line-height:18px}",
			".tf_ruleName:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}",
			".tf_ruleName[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".tf_ruleSummary{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;word-break:break-word}",
			// 卡片页脚：说明文字占左侧，操作按钮靠右下，与内置卡片的说明行同一高度。
			".tf_cardFoot{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;margin-top:6px}",
			".tf_cardActions{display:inline-flex;gap:6px;flex:none;margin-left:auto}",
			// provider / model 组合框：输入框 + 右侧箭头，下拉列表复用官方 Menu。
			// 外框与输入框同一套描边、圆角与底色，聚焦时整体换成品牌色描边。
			".tf_combo{display:flex;align-items:center;box-sizing:border-box;width:100%;min-width:0;height:28px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}",
			".tf_combo:focus-within{border-color:var(--dsw-alias-brand-primary)}",
			".tf_comboInput{box-sizing:border-box;flex:1;min-width:0;height:100%;padding:0 4px 0 10px;border:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;outline:none}",
			".tf_comboToggle{display:inline-flex;align-items:center;justify-content:center;flex:none;width:26px;height:100%;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
			".tf_comboToggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".tf_comboToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}",
			// 只读选择器（币种、峰谷规则）的取值区：与组合框输入区同一套字号与内距，
			// 但它是按钮（整块可点开），因此要自己抹掉按钮的默认外观。
			".tf_comboValue{flex:1;min-width:0;padding:0 4px 0 10px;border:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}",
			".tf_menuList{min-width:220px;max-width:min(360px,calc(100vw - 24px));max-height:min(320px,50vh)}",
			// 保存条常驻顶部且吸顶，正文会从它下面滚过。吸顶控件必须用**不透明**
			// 表面：面板自身那层毛玻璃靠 `backdrop-filter` 生效，但保存条嵌在已经
			// 有 `backdrop-filter` 的面板里，嵌套的滤镜不会再去模糊祖先之外的内容，
			// 于是半透明底色就直接透出滚过去的正文。官方对 sticky 控件也是这条规矩
			// （TerminalBlock.module.css：「Card surface, not transparent」）。
			//
			// `--dsw-alias-bg-layer-3` 正是 0.1.7-alpha.1 之前 `--dsw-specific-menu`
			// 的值，分主题（浅 bluish-00 / 深 bluish-800），因此这里用的是面板材质的
			// 不透明等价物，两个主题与全部版本都成立。
			".tf_saveBar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none;padding:8px 10px;margin-bottom:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-3);position:sticky;top:0;z-index:2}",
			".tf_saveState{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-left:auto}",
			".tf_settings{padding:0}",
			// 按供应商折叠的条目分组：表头是一个整宽的 28px 按钮（与按钮同高的官方紧凑档），
			// 展开后条目缩进一段并带一条发丝左轨，一眼能看出归属哪个供应商。
			".tf_providerGroup{margin-top:10px}",
			".tf_providerToggle{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;height:28px;padding:0 8px 0 6px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;text-align:left}",
			".tf_providerToggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
			".tf_providerToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}",
			".tf_providerCaret{display:inline-flex;align-items:center;flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .12s ease}",
			".tf_providerCaret[data-collapsed]{transform:rotate(-90deg)}",
			".tf_providerName{flex:1;min-width:0;color:var(--dsw-alias-label-primary);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".tf_providerCount{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}",
			".tf_providerBody{margin-top:6px;padding-left:8px;border-left:0.5px solid var(--dsw-alias-border-l4)}",
			// 胶囊与官方统计胶囊、上下文表盘同处 composer dock 的一行：0.1.6-alpha.2
			// 起 dock 被抽成一行 flex，slot 的每个 occupant 都是它的直接子项，本插件
			// 因此只做一件事——让自己的根节点与官方 StatsPills.root 同规格，由 dock
			// 负责间距、居中与上边距。
			//
			// 依旧不改写 InputBar 的布局：把并排改成上下、或反过来，都属于改写承载
			// 其他 occupant 的父容器，官方调整 dock 结构时会让输入区变形，这是破坏性
			// 失败而不只是降级。0.1.6-alpha.1 的纵向 dock 下，根节点不带宽度会被
			// `align-items:center` 居中，观感同样正确。
		].join("");
		const tagId = "dsh-token-fee/TokenFee.module.css";

		/**
		 * 注入本插件唯一的样式表，返回释放函数。
		 *
		 * 已有的同 id 标签会复用（HMR 后重新 apply 时不会堆积），但只有本次真正
		 * 创建的那个才由返回的释放函数移除——移除别人的标签会让仍在挂载的实例
		 * 丢样式。注册即效果：插件卸载时样式随之撤销。
		 * @returns 释放函数，移除本次创建的标签。
		 */
		function installStyles() {
			if (typeof document === "undefined") return () => {};
			if (document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") !== null) {
				return () => {};
			}
			const tag = document.createElement("style");
			tag.dataset.plugin = "@lantiosity/dsh-token-fee";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
			};
		}
		const S = {
			root: "tf_root",
			pill: "tf_pill",
			amount: "tf_amount",
			text: "tf_text",
			sep: "tf_sep",
			mode: "tf_mode",
			tariff: "tf_tariff",
			countdown: "tf_countdown",
			panel: "tf_panel",
			panelHeader: "tf_panelHeader",
			panelTitle: "tf_panelTitle",
			panelActions: "tf_panelActions",
			tabs: "tf_tabs",
			tab: "tf_tab",
			body: "tf_body",
			iconButton: "tf_iconButton",
			total: "tf_total",
			totalLabel: "tf_totalLabel",
			totalValue: "tf_totalValue",
			totalExact: "tf_totalExact",
			group: "tf_group",
			groupHead: "tf_groupHead",
			groupName: "tf_groupName",
			groupMeta: "tf_groupMeta",
			card: "tf_card",
			cardToggle: "tf_cardToggle",
			cardCaret: "tf_cardCaret",
			cardTokens: "tf_cardTokens",
			model: "tf_model",
			cardAmount: "tf_cardAmount",
			rows: "tf_rows",
			priceTable: "tf_priceTable",
			priceHead: "tf_priceHead",
			priceRowLabel: "tf_priceRowLabel",
			priceValue: "tf_priceValue",
			rowLabel: "tf_rowLabel",
			rowTokens: "tf_rowTokens",
			rowCost: "tf_rowCost",
			badges: "tf_badges",
			badge: "tf_badge",
			note: "tf_note",
			error: "tf_error",
			warn: "tf_warn",
			empty: "tf_empty",
			section: "tf_section",
			sectionHead: "tf_sectionHead",
			sectionTitle: "tf_sectionTitle",
			sectionHint: "tf_sectionHint",
			field: "tf_field",
			fieldLabel: "tf_fieldLabel",
			input: "tf_input",
			select: "tf_select",
			grid2: "tf_grid2",
			grid4: "tf_grid4",
			searchPriceRow: "tf_searchPriceRow",
			searchPriceName: "tf_searchPriceName",
			checkRow: "tf_checkRow",
			days: "tf_days",
			day: "tf_day",
			windows: "tf_windows",
			window: "tf_window",
			windowDash: "tf_windowDash",
			windowHint: "tf_windowHint",
			clock: "tf_clock",
			clockSep: "tf_clockSep",
			entryHead: "tf_entryHead",
			entryName: "tf_entryName",
			entryScope: "tf_entryScope",
			ruleName: "tf_ruleName",
			ruleSummary: "tf_ruleSummary",
			cardFoot: "tf_cardFoot",
			cardActions: "tf_cardActions",
			combo: "tf_combo",
			comboInput: "tf_comboInput",
			comboToggle: "tf_comboToggle",
			comboValue: "tf_comboValue",
			menuList: "tf_menuList",
			saveBar: "tf_saveBar",
			saveState: "tf_saveState",
			settings: "tf_settings",
			providerGroup: "tf_providerGroup",
			providerToggle: "tf_providerToggle",
			providerCaret: "tf_providerCaret",
			providerName: "tf_providerName",
			providerCount: "tf_providerCount",
			providerBody: "tf_providerBody",
		};
		//#endregion

		//#region 定价换算（与 host 半同构的只读子集）
		const TOKENS_PER_MILLION = 1000000;
		/** 计费桶顺序，同时是详情面板的行顺序。 */
		const BUCKETS = ["input", "cacheRead", "cacheWrite", "output"];
		const DEFAULT_CURRENCY = "CNY";
		const PRICING_PATH = "/api/token-fee/pricing";
		/**
		 * 其它会话（子代理）用量的端点。
		 *
		 * 子代理跑在自己的会话里，用量不在本会话的事件流里，`tokenFee` 投影因此只
		 * 统计本会话自己；这个端点按会话 id 取回子会话的用量行。
		 */
		const SUBAGENTS_PATH = "/api/token-fee/subagents";
		/** 路由建议（provider / 模型）独立端点：模型发现可能很慢，不能拖住价目表。 */
		const ROUTES_PATH = "/api/token-fee/routes";
		/** 路由建议在编辑器里的最长展示缓存（与 host 端 30 秒 TTL 对齐）。 */
		const ROUTES_REFRESH_MS = 30_000;
		const PRICING_RESET_PATH = "/api/token-fee/pricing/reset";
		const ACTION_HEADER = "x-dsh-token-fee-action";
		/**
		 * 只读内置区分组用的折叠键前缀。
		 *
		 * 两段列表各自按供应商折叠，同名供应商（例如自定义里也有一条
		 * deepseek-official）应当各折各的，因此内置区用前缀把键空间分开。
		 */
		const BUILTIN_PREFIX = "builtin:";

		/**
		 * 同义路由 id 到内置条目所用路由 id 的别名，与 host 半保持一致。
		 *
		 * `deepseek-account` 是 DSH 的 DeepSeek 账号路由（界面里叫「DeepSeek 账号」），
		 * 与 `deepseek-official` 共用同一套传输与同一份模型目录。这里必须同步：胶囊上的
		 * 计费模式与面板里的金额都走这份镜像实现，漏掉会让账号路由显示成未配置价格。
		 */
		const PROVIDER_ALIASES = { deepseek: "deepseek-official", "deepseek-account": "deepseek-official" };
		/** 同义模型名到内置条目所用模型名的别名。 */
		const MODEL_ALIASES = {
			"deepseek-v4-flash": "deepseek-flash",
			"deepseek-v4-flash-vision-exp": "deepseek-flash",
		};

		/** 条目对给定身份的匹配得分：精确 0，provider 通配 1，model 通配 2，全通配 3。 */
		function matchScore(entry, provider, model) {
			const providerHit = entry.provider === "*" || entry.provider === provider;
			const modelHit = entry.model === "*" || entry.model === model;
			if (!providerHit || !modelHit) return null;
			if (entry.provider !== "*" && entry.model !== "*") return 0;
			if (entry.model !== "*") return 1;
			if (entry.provider !== "*") return 2;
			return 3;
		}

		/** 在给定身份上取最优条目。 */
		function bestMatch(entries, provider, model) {
			let best = null;
			let bestScore = Infinity;
			for (const entry of entries) {
				const score = matchScore(entry, provider, model);
				if (score === null || score >= bestScore) continue;
				best = entry;
				bestScore = score;
				if (score === 0) break;
			}
			return best;
		}

		/** 解析 provider/model 的价目条目，未命中时依次回退到路由别名与模型别名。 */
		function matchEntry(entries, provider, model) {
			const providerAlias = PROVIDER_ALIASES[provider];
			const modelAlias = MODEL_ALIASES[model];
			const candidates = [[provider, model]];
			if (providerAlias !== undefined) candidates.push([providerAlias, model]);
			if (modelAlias !== undefined) candidates.push([provider, modelAlias]);
			if (providerAlias !== undefined && modelAlias !== undefined) candidates.push([providerAlias, modelAlias]);
			for (const [candidateProvider, candidateModel] of candidates) {
				const hit = bestMatch(entries, candidateProvider, candidateModel);
				if (hit !== null) return hit;
			}
			return null;
		}

		/** 一个用量行的四个桶归零。 */
		function zeroBuckets() {
			return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		}

		/**
		 * 取某条目在某时段下的单位价格块。
		 *
		 * 只有 `offPeak` 走空闲价块；`flat`（折叠时没有峰谷判定，例如条目当时还不
		 * 存在或只有统一单价）按高峰价块计——那正是「统一单价」的全部含义。
		 */
		function unitPricesOf(entry, tariff) {
			return entry.prices.offPeak !== undefined && tariff === "offPeak" ? entry.prices.offPeak : entry.prices.peak;
		}

		/** 星期缩写到 `Date.getDay()` 的编号，与 host 半一致。 */
		const WEEKDAY_NUMBER = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

		/** 把 `HH:MM` 解析成当日分钟数；非法时为 null。 */
		function minuteOf(clock) {
			const match = /^(\d{2}):(\d{2})$/.exec(String(clock));
			if (match === null) return null;
			const hour = Number(match[1]);
			const minute = Number(match[2]);
			if (hour > 23 || minute > 59) return null;
			return hour * 60 + minute;
		}

		/**
		 * 每个时区一个 `Intl.DateTimeFormat`，复用到会话结束。
		 *
		 * 倒计时路径每秒要多次把时间戳换成墙上时间；每次 new 一个 formatter 是这里最大
		 * 的开销。时区数量有限，按 zone 缓存不会涨。
		 */
		const zonedFormatters = new Map();

		/** 取（或建）某个时区的墙上时间格式化器。 */
		function zonedFormatter(timezone) {
			let formatter = zonedFormatters.get(timezone);
			if (formatter === undefined) {
				formatter = new Intl.DateTimeFormat("en-US", {
					timeZone: timezone,
					year: "numeric",
					month: "2-digit",
					day: "2-digit",
					weekday: "short",
					hour: "2-digit",
					minute: "2-digit",
					second: "2-digit",
					hourCycle: "h23",
				});
				zonedFormatters.set(timezone, formatter);
			}
			return formatter;
		}

		/** 把时间戳换成调度时区下的墙上时间（含秒）。 */
		function zonedParts(timestamp, timezone) {
			const parts = Object.fromEntries(zonedFormatter(timezone).formatToParts(new Date(timestamp))
				.filter(part => part.type !== "literal")
				.map(part => [part.type, part.value]));
			return {
				year: Number(parts.year),
				month: Number(parts.month),
				day: Number(parts.day),
				weekday: WEEKDAY_NUMBER[parts.weekday],
				minute: Number(parts.hour) * 60 + Number(parts.minute),
				second: Number(parts.second),
			};
		}

		/** 某时刻在调度时区下的 UTC 偏移（毫秒）。 */
		function zoneOffsetMs(timestamp, timezone) {
			const clock = zonedParts(timestamp, timezone);
			const wall = Date.UTC(
				clock.year,
				clock.month - 1,
				clock.day,
				Math.floor(clock.minute / 60),
				clock.minute % 60,
				clock.second,
			);
			return wall - Math.floor(timestamp / 1000) * 1000;
		}

		/**
		 * 把调度时区下的墙上时间换算成**所有**对应的绝对时间戳。
		 *
		 * 与 host 半 `pricing.js` 的 `wallClockTimestamps` 逐字同构。夏令时让「墙上时刻
		 * → 绝对时刻」变成 0～2 个解：春令时跳过的那一小时没有任何解，秋令时重复的那
		 * 一小时有两个解。只按单条偏移修正一次的旧实现两个方向都会错，胶囊上的倒计时
		 * 因此在 DST 切换日错到 21–24 小时。
		 */
		function wallClockTimestamps(wall, timezone) {
			const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second ?? 0);
			const probes = [naive - 26 * 3600000, naive + 26 * 3600000, naive];
			const solutions = new Set();
			for (const probe of probes) {
				const instant = naive - zoneOffsetMs(probe, timezone);
				const clock = zonedParts(instant, timezone);
				if (clock.year === wall.year
					&& clock.month === wall.month
					&& clock.day === wall.day
					&& clock.minute === wall.hour * 60 + wall.minute
					&& clock.second === (wall.second ?? 0)) {
					solutions.add(instant);
				}
			}
			return [...solutions].sort((left, right) => left - right);
		}

		/**
		 * 在 `[from, to]` 之间寻找 UTC 偏移发生变化的时刻（分钟精度），与 host 半同构。
		 *
		 * 只比较窗口两端：真实时区的偏移变化只来自夏令时，两次切换相隔数月，几十天的
		 * 窗口里最多一次。两端相同即认为没有切换（2 次 Intl），不同则二分到分钟。
		 */
		function transitionBetween(timezone, from, to) {
			const startOffset = zoneOffsetMs(from, timezone);
			if (zoneOffsetMs(to, timezone) === startOffset) return null;
			let low = from;
			let high = to;
			while (high - low > 60000) {
				const mid = low + Math.floor((high - low) / 120000) * 60000;
				if (mid <= low) break;
				if (zoneOffsetMs(mid, timezone) === startOffset) low = mid;
				else high = mid;
			}
			return high;
		}

		/**
		 * 判定一个时间戳落在条目调度的哪个时段。
		 *
		 * 与 host 半 `pricing.js` 的 `tariffAt` 逐字同构：host 用它给每个用量样本
		 * 定档，浏览器用它渲染「当前时段」，两侧不一致会让倒计时指向错误的时刻。
		 *
		 * `holidays` / `workdays` 到这里已经是日期数组：集合名由 host 在归一化时
		 * 展开，快照里传给浏览器的就是展开后的结果，因此这里不必认识集合名。
		 */
		/** 按调度对象缓存的例外日期集合与扫描上限。 */
		const scheduleInfoCache = new WeakMap();

		/**
		 * 取（或建）一个调度的查询辅助结构，与 host 半 `scheduleInfo` 同构。
		 *
		 * `holidays` / `workdays` 是日期数组，`tariffAt` 每秒要查；62 个日期的 `includes`
		 * 是线性扫描。这里一次性转成 Set 并按调度对象缓存（调度是冻结对象）。
		 */
		function scheduleInfo(schedule) {
			const cached = scheduleInfoCache.get(schedule);
			if (cached !== undefined) return cached;
			const holidays = new Set(schedule.holidays ?? []);
			const workdays = new Set(schedule.workdays ?? []);
			let first = Infinity;
			let last = -Infinity;
			for (const date of [...holidays, ...workdays]) {
				const time = Date.parse(`${date}T00:00:00Z`);
				if (!Number.isFinite(time)) continue;
				if (time < first) first = time;
				if (time > last) last = time;
			}
			const spanDays = first === Infinity ? 0 : Math.max(0, Math.round((last - first) / 86400000));
			const info = { holidays, workdays, maxScanDays: Math.min(400, 8 + spanDays) };
			scheduleInfoCache.set(schedule, info);
			return info;
		}

		function tariffAt(entry, timestamp) {
			if (entry.prices.offPeak === undefined || entry.schedule === null || entry.schedule === undefined) return "peak";
			if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "peak";
			const schedule = entry.schedule;
			const info = scheduleInfo(schedule);
			const clock = zonedParts(timestamp, schedule.timezone);
			const date = String(clock.year).padStart(4, "0") + "-" + String(clock.month).padStart(2, "0") + "-" + String(clock.day).padStart(2, "0");
			// 法定节假日不算高峰，优先于高峰星期与调休——同一天同时出现在两张表里时以假期为准。
			if (info.holidays.has(date)) return "offPeak";
			const peakDay = schedule.peakDays.includes(clock.weekday) || info.workdays.has(date);
			if (!peakDay) return "offPeak";
			const inWindow = schedule.peakWindows.some(([start, end]) => {
				const from = minuteOf(start);
				const to = minuteOf(end);
				return from !== null && to !== null && clock.minute >= from && clock.minute < to;
			});
			return inWindow ? "peak" : "offPeak";
		}

		/**
		 * 找出一个时刻之后的下一次时段切换。
		 *
		 * 与 host 半 `pricing.js` 的 `nextTariffBoundary` 逐字同构。时段只可能在三类
		 * 时刻变化：墙上边界（零点 / 窗口起止）、UTC 偏移跳变瞬间（春令时跳过的那小时
		 * 里没有任何墙上时刻对应，切换发生在跳变那一刻）、以及秋令时重复小时的两个解。
		 *
		 * **当天内提前返回**：真正的切换点通常就在当天或次日。旧实现先把最多 400 天 ×
		 * 5 个边界 × 3 个探针的候选全部枚举完再排序——随包节假日数据跨 2026–2027 时，
		 * 一次调用要 1.2 万次 `Intl.formatToParts`、约 55 ms，而这里每秒被调用一次。
		 */
		function nextTariffBoundary(entry, timestamp) {
			const schedule = entry.schedule;
			const info = scheduleInfo(schedule);
			const current = tariffAt(entry, timestamp);
			const clock = zonedParts(timestamp, schedule.timezone);
			const boundaries = new Set([0]);
			for (const [start, end] of schedule.peakWindows) {
				boundaries.add(minuteOf(start));
				boundaries.add(minuteOf(end));
			}
			const minutes = [...boundaries].filter(value => value !== null).sort((a, b) => a - b);
			const dayMs = 86400000;
			const maxOffset = info.maxScanDays;
			const horizon = timestamp + maxOffset * dayMs;
			// 偏移跳变在窗口内最多一次，先定位（两端相同只有 2 次 Intl，命中才二分）。
			// 它放进第 0 天的候选里：按天升序比较时，要么被同一天更早的候选抢先，
			// 要么作为「前面几天都没有切换」时的正确结果返回。
			const transition = transitionBetween(schedule.timezone, timestamp, horizon);
			for (let dayOffset = 0; dayOffset <= maxOffset; dayOffset += 1) {
				const date = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + dayOffset));
				const candidates = [];
				for (const minute of minutes) {
					for (const instant of wallClockTimestamps({
						year: date.getUTCFullYear(),
						month: date.getUTCMonth() + 1,
						day: date.getUTCDate(),
						hour: Math.floor(minute / 60),
						minute: minute % 60,
						second: 0,
					}, schedule.timezone)) {
						if (instant > timestamp) candidates.push(instant);
					}
				}
				if (dayOffset === 0 && transition !== null && transition > timestamp) candidates.push(transition);
				candidates.sort((left, right) => left - right);
				for (const instant of candidates) {
					const tariff = tariffAt(entry, instant);
					if (tariff !== current) return { at: instant, tariff };
				}
			}
			return null;
		}

		/** 条目在某一时刻的计费状态，与 host 半 `tariffStateAt` 同构。 */
		/** 下一次切换点按条目缓存，与 host 半 `cachedNextBoundary` 同构。 */
		const boundaryCache = new WeakMap();

		/** 取（或重算）一个条目的下一次切换点：没跨过它就一直是同一个结果。 */
		function cachedNextBoundary(entry, timestamp) {
			const cached = boundaryCache.get(entry);
			if (cached !== undefined && timestamp >= cached.since && timestamp < cached.next.at) return cached.next;
			const next = nextTariffBoundary(entry, timestamp);
			if (next !== null) boundaryCache.set(entry, { since: timestamp, next });
			return next;
		}

		function tariffStateAt(entry, timestamp) {
			if (entry.prices.offPeak === undefined || entry.schedule === null || entry.schedule === undefined
				|| typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
				return { split: false, tariff: "peak", nextTariff: null, remainingMs: null };
			}
			const tariff = tariffAt(entry, timestamp);
			const next = cachedNextBoundary(entry, timestamp);
			return {
				split: true,
				tariff,
				nextTariff: next === null ? null : next.tariff,
				remainingMs: next === null ? null : Math.max(0, next.at - timestamp),
			};
		}

		/**
		 * 折叠一个用量样本时的时段归属，与 host 半 `tariffOf` 同构。
		 *
		 * 投影里的 `row.tariff` 是 host 折叠时写下的，这里只用于**展示**（例如判断
		 * 某一行是不是「折叠时没有峰谷判定」）。`flat` 行表示当时没有可用的两档价格，
		 * 浏览器按当前条目把它当统一单价处理，并单独提示，而不是默默当成高峰。
		 */
		function tariffOf(entry, timestamp) {
			if (entry === null || entry === undefined) return "flat";
			if (entry.prices.offPeak === undefined || entry.schedule === null || entry.schedule === undefined) return "flat";
			if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "flat";
			return tariffAt(entry, timestamp);
		}

		/**
		 * 本会话的计费模式：取决于**当前正在使用的模型**。
		 *
		 * 投影里的 `route` 是最近一次请求的路由，因此它命中的价目条目就是此刻
		 * 在计价的条目：该条目只有单一单价时为 `flat`（统一），配了空闲价时为
		 * `split`（峰谷），此时再给出当前时段与下一次切换的剩余时间。
		 *
		 * 不按「会话里出现过的所有条目」判定：一个会话可以先后用多个模型，混在
		 * 一起只能得到「既统一又峰谷」这种没有意义的结论，而用户要问的是「我
		 * 现在按哪种价在烧钱」。
		 * @param entry - 当前路由命中的价目条目，未命中为 null。
		 * @param now - 当前时间戳。
		 * @returns `null`（当前模型没有价目条目）或 {@link tariffStateAt} 的结果。
		 */
		function describeBilling(entry, now) {
			if (entry === null || entry === undefined) return null;
			// 非有限时间戳（NaN / Infinity）时不该把 RangeError 抛给渲染层：直接当作
			// 「没有可用的计费状态」，界面就不显示时段/倒计时，而不是整块崩掉。
			if (typeof now !== "number" || !Number.isFinite(now)) return null;
			return tariffStateAt(entry, now);
		}

		/**
		 * 倒计时文本 `hh:mm:ss`。
		 *
		 * 小时不进位到天：跨周末的长间隔按总小时数显示（例如 63:00:00），比
		 * 「2 天 15 小时」更贴近「还剩多久」这一个问题。向上取整，最后一秒不会
		 * 提前显示 00:00:00。
		 */
		function formatCountdown(ms) {
			const total = Math.max(0, Math.ceil((Number.isFinite(ms) ? ms : 0) / 1000));
			const hours = Math.floor(total / 3600);
			const minutes = Math.floor((total % 3600) / 60);
			const seconds = total % 60;
			return String(hours).padStart(2, "0")
				+ ":" + String(minutes).padStart(2, "0")
				+ ":" + String(seconds).padStart(2, "0");
		}

		/**
		 * 把 `tokenFee` 投影换算成展示视图。
		 *
		 * 行按供应商分组，组内按模型聚合：同一模型的高峰与空闲行合并为一条，
		 * 四个桶的 token 数相加、金额按各自时段单价分别计算后相加，因此卡片上
		 * 的分桶金额之和恒等于该模型的合计。未配置价格的模型照常展示 token 数，
		 * 金额为空且不计入总计。
		 *
		 * `flat` 行（host 折叠时还没有可用的两档价格）单独计数：条目现在有峰谷价
		 * 时它们本不该存在，出现就说明那段历史是在价目表补齐之前折叠的，明细里要
		 * 看得见，而不是被默默按高峰价计。
		 *
		 * 多币种与 host 半 `computeCost` 同构：`amount` 只累加展示币种，各币种原值
		 * 进 `byCurrency` 与并列展示用的 `totals`；配了汇率时 `convertedAmount` 给出
		 * 折算合计，**缺任一外币汇率就是 null**——不让界面显示一个悄悄漏币的合计。
		 * @param usage - `tokenFee` 投影。
		 * @param entries - 归一化后的价目表。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - `{ 币种: 汇率 }`，1 单位该币种等于多少展示币种。
		 * @returns 展示视图。
		 */
		function computeView(usage, entries, displayCurrency, exchangeRates) {
			const rows = usage?.rows ?? [];
			const models = new Map();
			for (const row of rows) {
				const key = row.provider + "\u0000" + row.model;
				const previous = models.get(key);
				const entry = previous === undefined ? matchEntry(entries, row.provider, row.model) : previous.entry;
				const buckets = previous === undefined ? zeroBuckets() : previous.buckets;
				const amounts = previous === undefined ? zeroBuckets() : previous.amounts;
				const nextBuckets = {};
				const nextAmounts = {};
				const unit = entry === null ? null : unitPricesOf(entry, row.tariff);
				let rowAmount = previous === undefined ? 0 : previous.amount;
				let flatTokens = previous === undefined ? 0 : previous.flatTokens;
				for (const bucket of BUCKETS) {
					const tokens = (row[bucket] ?? 0);
					nextBuckets[bucket] = buckets[bucket] + tokens;
					const cost = unit === null ? 0 : tokens / TOKENS_PER_MILLION * (unit[bucket] ?? 0);
					nextAmounts[bucket] = amounts[bucket] + cost;
					rowAmount += cost;
					if (row.tariff === "flat") flatTokens += tokens;
				}
				models.set(key, {
					provider: row.provider,
					model: row.model,
					buckets: nextBuckets,
					amounts: nextAmounts,
					entry,
					priced: entry !== null,
					currency: entry === null ? null : entry.currency,
					amount: rowAmount,
					flatTokens,
				});
			}
			const groups = new Map();
			const byCurrency = {};
			let amount = 0;
			let tokens = 0;
			let unpricedCount = 0;
			let flatTokens = 0;
			for (const item of models.values()) {
				const rowTokens = BUCKETS.reduce((sum, bucket) => sum + item.buckets[bucket], 0);
				tokens += rowTokens;
				if (item.priced && item.currency !== null) {
					byCurrency[item.currency] = (byCurrency[item.currency] ?? 0) + item.amount;
					if (item.currency === displayCurrency) amount += item.amount;
				} else {
					unpricedCount += 1;
				}
				// 只有「条目现在有峰谷价」时，`flat` 行才是异常；统一单价下它就是常态。
				if (item.entry !== null && item.entry.prices.offPeak !== undefined) flatTokens += item.flatTokens;
				const group = groups.get(item.provider)
					?? { provider: item.provider, models: [], tokens: 0, amount: 0, byCurrency: {} };
				group.models.push({ ...item, tokens: rowTokens });
				group.tokens += rowTokens;
				// 供应商行也要按币种分别累加：只记展示币种的话，美元那部分在
				// 「供应商 · token · 金额」这一行上会直接消失。
				if (item.priced && item.currency !== null) {
					group.byCurrency[item.currency] = (group.byCurrency[item.currency] ?? 0) + item.amount;
					if (item.currency === displayCurrency) group.amount += item.amount;
				}
				groups.set(item.provider, group);
			}
			return {
				currency: displayCurrency,
				amount,
				tokens,
				unpricedCount,
				flatTokens,
				byCurrency,
				// 并列展示用：展示币种在前，其余按金额降序，只含金额大于 0 的币种。
				totals: currencyTotals(byCurrency, displayCurrency),
				// 折算合计：缺任一外币汇率就是 null（与 host 半同一条判据）。
				convertedAmount: convertedAmountOf(byCurrency, displayCurrency, exchangeRates),
				missingRates: Object.keys(byCurrency).filter(code => code !== displayCurrency && byCurrency[code] > 0 && exchangeRates?.[code] === undefined),
				mixedCurrency: Object.keys(byCurrency).some(code => code !== displayCurrency && byCurrency[code] > 0),
				groups: [...groups.values()]
					.map(group => ({
						...group,
						// 每个供应商同样带上并列合计与折算合计，渲染层才能和总计说同一件事。
						totals: currencyTotals(group.byCurrency, displayCurrency),
						convertedAmount: convertedAmountOf(group.byCurrency, displayCurrency, exchangeRates),
					}))
					.sort((a, b) => b.tokens - a.tokens),
			};
		}

		/**
		 * 把各币种金额折算成展示币种的合计。
		 *
		 * 只有每一种有金额的币种都配了汇率才返回值：半个合计比没有合计更危险，
		 * 它看起来像「全部算完了」，实际漏掉了一种币。
		 * @param byCurrency - `{ 币种: 金额 }`。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - `{ 币种: 汇率 }`。
		 * @returns 折算合计；任一外币缺汇率时为 null。
		 */
		function convertedAmountOf(byCurrency, displayCurrency, exchangeRates) {
			let total = 0;
			for (const [currency, amount] of Object.entries(byCurrency)) {
				if (amount === 0) continue;
				if (currency === displayCurrency) {
					total += amount;
					continue;
				}
				const rate = exchangeRates?.[currency];
				if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
				total += amount * rate;
			}
			return total;
		}

		/**
		 * 并列展示用的币种合计：展示币种在前，其余按金额降序，只含金额大于 0 的。
		 * @param byCurrency - `{ 币种: 金额 }`。
		 * @param displayCurrency - 展示币种。
		 * @returns `[{ currency, amount }]`。
		 */
		function currencyTotals(byCurrency, displayCurrency) {
			return Object.entries(byCurrency ?? {})
				.filter(([, value]) => value > 0)
				.map(([code, value]) => ({ currency: code, amount: value }))
				.sort((a, b) => {
					if (a.currency === displayCurrency) return -1;
					if (b.currency === displayCurrency) return 1;
					return b.amount - a.amount;
				});
		}

		//#endregion

		//#region 格式化
		/** 货币格式化器缓存；非法币种码回退到 `代码 + 数字`。 */
		const moneyFormatters = new Map();

/** 币种标准小数位缓存。 */
const currencyDigitCache = new Map();

		/** 高精度金额格式化器缓存，键为 `币种|小数位`。 */
		const preciseFormatters = new Map();

		/** 千分位整数格式化器：无参数，构造一次即可。 */
		const tokenFormatter = new Intl.NumberFormat(undefined);

		/** 币种名称格式化器缓存：每次渲染都新建一个会白白付出构造开销。 */
		const currencyNames = new Map();

		/** 精确到分的金额文本（四舍五入）。 */
		/**
		 * 某币种的标准小数位数（JPY 0 位、CNY/USD 2 位、BHD 3 位）。
		 *
		 * 固定两位会让日元显示成 `¥0.00`、巴林第纳尔被截掉第三位。这里向
		 * `Intl.NumberFormat` 要标准值并缓存；未知币种/环境不支持时退回 2 位。
		 * @param code - 币种代码。
		 * @returns 小数位数。
		 */
		function currencyDigits(code) {
			const cached = currencyDigitCache.get(code);
			if (cached !== undefined) return cached;
			let digits = 2;
			try {
				digits = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits;
				if (!Number.isInteger(digits)) digits = 2;
			} catch {
				digits = 2;
			}
			currencyDigitCache.set(code, digits);
			return digits;
		}

		function formatMoney(value, currency) {
			const code = currency ?? DEFAULT_CURRENCY;
			let formatter = moneyFormatters.get(code);
			if (formatter === undefined) {
				try {
					const digits = currencyDigits(code);
					formatter = new Intl.NumberFormat(undefined, {
						style: "currency",
						currency: code,
						minimumFractionDigits: digits,
						maximumFractionDigits: digits,
					});
				} catch {
					formatter = null;
				}
				moneyFormatters.set(code, formatter);
			}
			if (formatter === null) return value.toFixed(currencyDigits(code)) + " " + code;
			return formatter.format(value);
		}

		/** 高精度金额文本：小数位随数量级放大（4 / 6 / 8 位），小于一分钱时用 8 位。 */
		function formatPreciseMoney(value, currency) {
			if (value === 0) return formatMoney(0, currency);
			const magnitude = Math.abs(value);
			const digits = magnitude >= 0.01 ? 4 : magnitude >= 0.0001 ? 6 : 8;
			const code = currency ?? DEFAULT_CURRENCY;
			let formatter = preciseFormatters.get(code + "|" + digits);
			if (formatter === undefined) {
				try {
					formatter = new Intl.NumberFormat(undefined, {
						style: "currency",
						currency: code,
						minimumFractionDigits: currencyDigits(code),
						maximumFractionDigits: Math.max(digits, currencyDigits(code)),
					});
				} catch {
					formatter = null;
				}
				preciseFormatters.set(code + "|" + digits, formatter);
			}
			if (formatter === null) return value.toFixed(Math.max(digits, currencyDigits(code))) + " " + code;
			return formatter.format(value);
		}

		/**
		 * 多币种并列的金额文本。
		 *
		 * 展示币种在前，其余按金额降序；没有外币时就是单一金额。并列而不是换算，
		 * 因此没有汇率也能把每种币的用量都摆出来——不丢信息。视图与供应商行共用。
		 * @param view - 带 `totals` 与 `currency` 的视图。
		 * @param precise - 用精确小数位（明细用）。
		 * @returns 形如 `¥1.23 + $0.56`。
		 */
		function totalsText(view, precise) {
			const format = precise ? formatPreciseMoney : formatMoney;
			const parts = view.totals.map(item => format(item.amount, item.currency));
			if (parts.length === 0) parts.push(format(0, view.currency));
			return parts.join(" + ");
		}

		/**
		 * 折算合计的文本；不可折算时为 null。
		 *
		 * 用 `≈` 而不是 `=`：这是按用户配置的汇率算出来的参考值，不是任何一方的
		 * 实际入账金额，也不该被当成官方数字。判据取自 `totals` 的长度而不是
		 * `mixedCurrency`，这样视图与供应商行两种形态都能直接传进来。
		 * @param view - 带 `totals`、`convertedAmount`、`currency` 的视图。
		 * @param precise - 用精确小数位。
		 * @returns 形如 `≈ ¥5.26`；只有一种币或配不出合计时为 null。
		 */
		function convertedText(view, precise) {
			if (view.totals.length <= 1 || view.convertedAmount === null) return null;
			const format = precise ? formatPreciseMoney : formatMoney;
			return "≈ " + format(view.convertedAmount, view.currency);
		}

		/**
		 * 汇率表的人话描述，用在明细的说明行里。
		 * @param exchangeRates - `{ 币种: 汇率 }`。
		 * @param displayCurrency - 展示币种。
		 * @returns 形如 `1 USD = 7.2 CNY`。
		 */
		function ratesText(exchangeRates, displayCurrency) {
			return Object.entries(exchangeRates ?? {})
				.filter(([code]) => code !== displayCurrency)
				.map(([code, rate]) => "1 " + code + " = " + rate + " " + displayCurrency)
				.join(" / ");
		}

		/** 千分位整数文本。 */
		function formatTokens(value) {
			return tokenFormatter.format(Math.round(value));		}

		/**
		 * 紧凑 token 文本：1.2M / 34.5K / 812。
		 *
		 * K 档要先看四舍五入后的结果：999 950 会进位成 1000K，而「1000K」是读者要
		 * 自己换算的写法——同一数量级该显示成 1M。
		 */
		function formatCompactTokens(value) {
			if (value < 1000) return String(Math.round(value));
			if (value < 1000000) {
				const thousands = Math.round(value / 100) / 10;
				return thousands >= 1000 ? "1M" : thousands + "K";
			}
			return (Math.round(value / 100000) / 10) + "M";
		}

		/** 单位价格文本：每百万 token 的金额。 */
		function formatUnitPrice(value, currency) {
			return formatPreciseMoney(value, currency) + "/M";
		}

		//#endregion

		//#region 价目表客户端
		/**
		 * 价目表读写句柄。由 `apply` 创建并注入组件，因此不是模块级单例。
		 */
		function createPricingApi() {
			let state = { status: "idle", data: null, error: null };
			const listeners = new Set();
			// 每次发起的请求各带一个代际号；只有最新一代的结果才允许落库，
			// 否则 GET 与 POST 重叠时旧快照会盖掉新结果。
			let generation = 0;
			const publish = (next) => {
				state = next;
				for (const listener of [...listeners]) listener();
			};
			const request = async (path, init) => {
				const response = await fetch(path, init);
				let body = null;
				try {
					body = await response.json();
				} catch {
					body = null;
				}
				if (!response.ok || body === null || body.ok !== true) {
					throw new Error((body && (body.message || body.error)) || "HTTP " + response.status);
				}
				return body;
			};
			return {
				get: () => state,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				/** 拉取有效价目表；`force` 为真时绕过已就绪缓存并抢占代际。 */
				async load(force) {
					// 只有 force 才抢占代际：普通加载在请求中时静默丢弃是刻意的
					// （避免重复请求），但显式重载必须能打断它。
					if (state.status === "loading" && force !== true) return;
					if (force !== true && state.status === "ready") return;
					const ticket = ++generation;
					publish({ ...state, status: "loading" });
					try {
						const body = await request(PRICING_PATH, { headers: { accept: "application/json" } });
						if (ticket !== generation) return;
						publish({ status: "ready", data: body, error: null });
					} catch (error) {
						if (ticket !== generation) return;
						publish({ status: "error", data: state.data, error: String((error && error.message) || error) });
					}
				},
				/** 覆盖保存用户价目表。 */
				/**
				 * 覆盖保存用户价目表。
				 *
				 * 汇率是同一份文件的一层，必须一起写：设置页的保存是整份覆盖写，请求体里
				 * 不带 `exchangeRates` 就等于「保存一次价目表把汇率清空」——v0.6.0 就是这样
				 * 回归过（helper 返回了汇率，但这里没把它序列化进请求体）。
				 * @param entries - 要落盘的条目。
				 * @param schedules - 要落盘的规则；null 表示不写该键。
				 * @param exchangeRates - 文件层汇率表；空表/缺省时不写该键。
				 */
				async save(entries, schedules, exchangeRates, searchPrices) {
					const ticket = ++generation;
					const rates = exchangeRates === undefined || exchangeRates === null ? {} : exchangeRates;
					const body = await request(PRICING_PATH, {
						method: "POST",
						headers: { "content-type": "application/json", [ACTION_HEADER]: "save" },
						body: JSON.stringify({
							entries,
							schedules,
							...(Object.keys(rates).length === 0 ? {} : { exchangeRates: rates }),
							...(searchPrices === undefined || searchPrices === null ? {} : { searchPrices }),
						}),
					});
					if (ticket !== generation) return body;
					// 保存响应不携带路由建议，沿用上一次 GET 的结果，
					// 否则编辑一次之后 provider / model 的建议列表就空了。
					publish({ status: "ready", data: { ...body, routes: state.data?.routes ?? [] }, error: null });
					return body;
				},
				/** 删除用户价目表文件，回到内置层。 */
				async reset() {
					const ticket = ++generation;
					const body = await request(PRICING_RESET_PATH, {
						method: "POST",
						headers: { "content-type": "application/json", [ACTION_HEADER]: "reset" },
						body: "{}",
					});
					if (ticket !== generation) return body;
					publish({ status: "ready", data: { ...body, routes: state.data?.routes ?? [] }, error: null });
					return body;
				},
				/**
				 * 懒加载路由建议（provider / 模型），与价目表分开。
				 *
				 * 建议只服务编辑器的输入联想：`llm.listModels` 可能很慢，放在价目表
				 * 的 GET 里会让胶囊刷新跟着等。这里由编辑器在挂载时单独取一次，
				 * 拿到后合并进已发布的快照（保存 / 重置会保留它）。
				 * @returns 路由建议数组（失败或旧 host 没有该端点时为空数组）。
				 */
				async loadRoutes() {
					const current = state.data?.routes;
					if (Array.isArray(current) && current.length > 0) return current;
					let body = null;
					try {
						body = await request(ROUTES_PATH, { method: "GET", headers: { accept: "application/json" } });
					} catch {
						// 旧版 host 没有这个端点（404）或服务缺失：建议功能降级为空，不影响计价。
						return [];
					}
					const routes = Array.isArray(body?.routes) ? body.routes : [];
					if (routes.length > 0 && state.data !== null) {
						publish({ status: "ready", data: { ...state.data, routes }, error: null });
					}
					return routes;
				},
			};
		}

		/** 订阅价目表句柄的 React 绑定；挂载时按需触发一次加载。 */
		function usePricingState(pricing) {
			const [snapshot, setSnapshot] = useState(() => pricing.get());
			useEffect(() => {
				setSnapshot(pricing.get());
				const unsubscribe = pricing.subscribe(() => setSnapshot(pricing.get()));
				void pricing.load(false);
				return unsubscribe;
			}, [pricing]);
			return snapshot;
		}

		/** 子代理用量的刷新间隔（毫秒）。 */
		const SUBAGENT_POLL_MS = 5000;

		/**
		 * 读取当前会话调用的子代理用量。
		 *
		 * 子代理跑在自己的会话里，用量不在本会话的事件流里 —— 所以 `tokenFee` 投影
		 * 天然只统计本会话自己。这里从 `subagentCatalog`（框架的子代理目录投影，
		 * 给出直接子会话的 id 与 label）取出 id，再找 host 要回那些会话的用量行。
		 *
		 * **轮询而不是订阅**：host 侧对活着的子代理读内存里的当前值、对已结束的读
		 * 持久化检查点，两者都没有推送通道。只在真的有子代理时轮询；没有子代理时
		 * 一次请求都不发。
		 *
		 * 子代理插件没装时 `subagentCatalog` 是 undefined，这里自然什么都不做。
		 * @param useProjection - 插槽标准套件提供的投影订阅钩子。
		 * @returns `{ catalog, children, error }`。
		 */
		function useSubagentUsage(useProjection) {
			const catalog = useProjection("subagentCatalog");
			const list = Array.isArray(catalog) ? catalog : [];
			// 依赖用 id 串而不是数组本身：投影每次折叠都会给出新数组，直接进依赖会
			// 让轮询在每次折叠后重启。
			const key = list.map((entry) => String(entry.id)).join(",");
			const [state, setState] = useState(() => ({ children: [], error: null, truncated: 0 }));
			useEffect(() => {
				if (key === "") {
					setState({ children: [], error: null, truncated: 0 });
					return undefined;
				}
				let alive = true;
				// 在途保护：一次读数可能要比 5 秒的轮询间隔更久（冷子会话 + 磁盘 + 网络），
				// 不拦的话请求会一层层叠起来，面板反而长时间「读不到用量」。
				let inFlight = false;
				// 退避：连续多次读数完全没变时跳过后面的轮询拍（最多退到 6 倍间隔），
				// 无活跃子代理的长会话因此不会每 5 秒都去读一遍日志。
				let lastSignature = '';
				let streak = 0;
				let skip = 0;
				const load = async () => {
					if (inFlight) return;
					// 页面不可见时不必轮询：胶囊常驻 dock，切到后台标签页后没人看这些数字。
					// （测试环境没有 document 时按「可见」处理。）
					if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
					inFlight = true;
					try {
						const response = await fetch(SUBAGENTS_PATH + "?ids=" + encodeURIComponent(key), {
							headers: { accept: "application/json" },
						});
						const body = await response.json();
						if (!alive) return;
						if (!response.ok || body === null || body.ok !== true) {
							throw new Error((body && (body.message || body.error)) || "HTTP " + response.status);
						}
						const signature = JSON.stringify(body.children ?? []);
						if (signature === lastSignature) {
							streak += 1;
							skip = Math.min(streak * 4, 24);
						} else {
							lastSignature = signature;
							streak = 0;
							skip = 0;
						}
						setState({
							children: Array.isArray(body.children) ? body.children : [],
							error: null,
							// 端点按 64 个 id 截断；被截掉的必须让面板说出来，不能静默丢弃。
							truncated: typeof body.truncated === "number" ? body.truncated : 0,
						});
					} catch (error) {
						if (!alive) return;
						// 保留上一次的结果：读失败不该让已经算出来的钱突然消失。
						setState((previous) => ({ children: previous.children, error: String((error && error.message) || error), truncated: previous.truncated }));
					} finally {
						inFlight = false;
					}
				};
				void load();
				const timer = setInterval(() => {
					if (skip > 0) {
						skip -= 1;
						return;
					}
					void load();
				}, SUBAGENT_POLL_MS);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, [key]);
			return { catalog: list, children: state.children, error: state.error, truncated: state.truncated };
		}

		/**
		 * 把子代理读数折成可渲染的视图（纯函数，便于测试）。
		 *
		 * 每个子代理用**与自身用量完全相同**的 {@link computeView} 换算，因此子代理
		 * 的峰谷判定、多币种、未定价计数与主会话是同一套口径，不会各算一套。
		 * @param children - 端点返回的 `[{ id, rows, source, reason }]`。
		 * @param catalog - `subagentCatalog` 投影，用于取 label 与 mode。
		 * @param entries - 有效价目条目。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - 汇率表。
		 * @returns `{ cards, rows, missing, total }`：`cards` 每项
		 *   `{ id, label, mode, view }`；`rows` 是全部子代理的原始行（并进合计用）；
		 *   `missing` 是读不到用量的个数；`total` 是子代理小计视图。
		 */
				/** 辅助花费（自动审核 / 搜索）统计端点。 */
		const AUX_PATH = "/api/token-fee/aux";

		/** 辅助用途 → 本地化标签键；未知用途回退为通用文案。 */
		const AUX_PURPOSE_LABEL = { "auto-review": "detail.auxAutoReview" };

		/**
		 * 把一笔展示币种的额外花费（如搜索单价 × 次数）并进视图的总计字段。
		 *
		 * 只动总计相关的字段（`byCurrency` / `totals` / `amount` / `convertedAmount`）；
		 * 分组、token 与未定价计数不变。`extra <= 0` 时原样返回。
		 * @param view - computeView 的结果。
		 * @param extra - 额外金额（展示币种）。
		 * @returns 合并后的视图。
		 */
				/**
		 * 把一个币种金额表折成 totalsText / convertedText 可用的摘要对象。
		 * @param byCurrency - { 币种: 金额 }。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - 汇率表。
		 * @returns 与 computeView 同形的金额字段。
		 */
		function currencySummary(byCurrency, displayCurrency, exchangeRates) {
			return {
				currency: displayCurrency,
				amount: byCurrency[displayCurrency] ?? 0,
				byCurrency,
				totals: currencyTotals(byCurrency, displayCurrency),
				convertedAmount: convertedAmountOf(byCurrency, displayCurrency, exchangeRates),
				missingRates: Object.keys(byCurrency).filter(code => code !== displayCurrency && byCurrency[code] > 0 && exchangeRates?.[code] === undefined),
				mixedCurrency: Object.keys(byCurrency).some(code => code !== displayCurrency && byCurrency[code] > 0),
			};
		}

		/**
		 * 把若干币种的额外花费（如搜索单价 × 次数）并进视图的总计字段。
		 *
		 * 只动总计相关的字段（byCurrency / totals / amount / convertedAmount / missingRates /
		 * mixedCurrency）；分组、token 与未定价计数不变。没有非零额外金额时原样返回。
		 * @param view - computeView 的结果。
		 * @param extraByCurrency - 额外金额（按币种）。
		 * @param exchangeRates - 汇率表（外币折算用）。
		 * @returns 合并后的视图。
		 */
		function addCurrencyCost(view, extraByCurrency, exchangeRates) {
			const extra = Object.entries(extraByCurrency ?? {})
				.filter(([, amount]) => typeof amount === "number" && Number.isFinite(amount) && amount > 0);
			if (extra.length === 0) return view;
			const byCurrency = { ...view.byCurrency };
			for (const [code, amount] of extra) byCurrency[code] = (byCurrency[code] ?? 0) + amount;
			const summary = currencySummary(byCurrency, view.currency, exchangeRates);
			return {
				...view,
				amount: summary.amount,
				byCurrency,
				totals: summary.totals,
				convertedAmount: summary.convertedAmount,
				missingRates: summary.missingRates,
				mixedCurrency: summary.mixedCurrency,
			};
		}

		/**
		 * 把 host 的辅助花费统计折成可渲染的视图。
		 *
		 * 自动审核等辅助模型调用的行带有 host 定档的 `tariff`，因此与主会话用同一个
		 * `computeView` 换算；搜索只记录次数，金额 = 各提供方自己的次数 × 该提供方的
		 * 单价（`searchPrices[provider] = { amount, currency }`）。没有配置单价的提供方
		 * 只计次数（计入 `unpriced`），**不会**套用其他提供方的价格——包括内置的
		 * DeepSeek 官方 Search API 价（只对应 `deepseek-search-api`）。
		 * @param aux - 端点响应里的 `{ purposes, searches }`（或 null）。
		 * @param entries - 有效价目条目。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - 汇率表。
		 * @param searchPrices - 生效的按提供方单价表（内置 + 文件层）。
		 * @returns `{ purposes: [{ purpose, calls, view }], rows, searches: { total, byProvider, byCurrency, priced, unpriced, summary } }`。
		 */
		function auxViews(aux, entries, displayCurrency, exchangeRates, searchPrices) {
			const purposes = [];
			const allRows = [];
			for (const [purpose, info] of Object.entries(aux?.purposes ?? {})) {
				const rows = Array.isArray(info?.rows) ? info.rows : [];
				allRows.push(...rows);
				purposes.push({
					purpose,
					calls: Number.isFinite(info?.calls) ? info.calls : rows.length,
					view: computeView({ rows }, entries, displayCurrency, exchangeRates),
				});
			}
			const searches = aux?.searches ?? { total: 0, byProvider: {} };
			const total = Number.isFinite(searches?.total) ? searches.total : 0;
			const byProvider = searches?.byProvider !== null && typeof searches?.byProvider === "object" ? searches.byProvider : {};
			// 按搜索提供方各自的单价计价（searchPrices[provider] = { amount, currency }）：
			// 没有配置单价的提供方只计次数，绝不套用其他提供方的价格——包括内置的官方 Search API 价。
			const byCurrency = {};
			let priced = 0;
			let unpriced = 0;
			for (const [provider, rawCount] of Object.entries(byProvider)) {
				const count = Number.isFinite(rawCount) ? rawCount : 0;
				if (count <= 0) continue;
				const price = searchPrices !== null && typeof searchPrices === "object" ? searchPrices[provider] : undefined;
				const valid = price !== undefined && price !== null
					&& typeof price.amount === "number" && Number.isFinite(price.amount) && price.amount >= 0
					&& typeof price.currency === "string" && price.currency !== "";
				if (valid) {
					byCurrency[price.currency] = (byCurrency[price.currency] ?? 0) + count * price.amount;
					priced += count;
				} else {
					unpriced += count;
				}
			}
			return {
				purposes,
				// 全部辅助调用的原始行：合并进总计用（与主会话 / 子代理行同一套换算）。
				rows: allRows,
				searches: {
					total,
					byProvider,
					byCurrency,
					priced,
					unpriced,
					// 供 totalsText / convertedText 使用：多币种并列 + 折算合计。
					summary: currencySummary(byCurrency, displayCurrency, exchangeRates),
				},
			};
		}

		/**
		 * 轮询某会话的辅助花费统计（自动审核 / 搜索）。
		 *
		 * 与 `useSubagentUsage` 同样的节拍：5 秒一次、在途保护、页面不可见时暂停。
		 * 没有 `sessionId`（例如首帧或非会话作用域）时不发请求、返回 null。
		 * @param sessionId - 当前会话 id。
		 * @returns `{ purposes, searches, error }` 或 null。
		 */
		function useAuxUsage(sessionId) {
			const [state, setState] = useState(null);
			useEffect(() => {
				if (typeof sessionId !== "string" || sessionId === "") return undefined;
				let alive = true;
				let inFlight = false;
				const load = async () => {
					if (inFlight) return;
					if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
					inFlight = true;
					try {
						const response = await fetch(AUX_PATH + "?session=" + encodeURIComponent(sessionId), {
							headers: { accept: "application/json" },
						});
						const body = await response.json();
						if (!alive) return;
						if (!response.ok || body === null || body.ok !== true) {
							throw new Error((body && (body.message || body.error)) || "HTTP " + response.status);
						}
						setState({
							purposes: body.purposes !== null && typeof body.purposes === "object" ? body.purposes : {},
							searches: body.searches !== null && typeof body.searches === "object" ? body.searches : { total: 0, byProvider: {} },
							error: null,
						});
					} catch (error) {
						if (!alive) return;
						setState((previous) => ({
							purposes: previous?.purposes ?? {},
							searches: previous?.searches ?? { total: 0, byProvider: {} },
							error: String((error && error.message) || error),
						}));
					} finally {
						inFlight = false;
					}
				};
				void load();
				const timer = setInterval(() => void load(), SUBAGENT_POLL_MS);
				return () => {
					alive = false;
					clearInterval(timer);
				};
			}, [sessionId]);
			return state;
		}

		function subagentViews(children, catalog, entries, displayCurrency, exchangeRates, truncated = 0) {
			const meta = new Map(catalog.map((entry) => [String(entry.id), entry]));
			const cards = [];
			const rows = [];
			let missing = 0;
			for (const child of Array.isArray(children) ? children : []) {
				const id = String(child?.id ?? "");
				if (id === "") continue;
				const info = meta.get(id);
				if (!Array.isArray(child?.rows)) {
					// 读不到就如实记一笔：少算的钱要说得出为什么少，而不是当成 0。
					missing += 1;
					cards.push({
						id,
						label: info?.label ?? id,
						mode: info?.mode ?? "unknown",
						view: null,
						empty: false,
						descendants: child?.descendants ?? 0,
						reason: child?.reason ?? "unknown",
					});
					continue;
				}
				rows.push(...child.rows);
				cards.push({
					id,
					label: info?.label ?? id,
					mode: info?.mode ?? "unknown",
					view: computeView({ rows: child.rows }, entries, displayCurrency, exchangeRates),
					// 空数组 = 这个子代理（及其派生）没有产生任何 LLM 用量，与「读不到」
					// 是两件事：前者该显示 0 并说明，后者才算未计入。
					empty: child.rows.length === 0,
					descendants: child?.descendants ?? 0,
					reason: null,
				});
			}
			return {
				cards,
				rows,
				missing,
				truncated,
				// 子代理小计：与主会话用同一次换算，因此「子代理合计 + 本会话合计」
				// 与「合计」三者不会因为口径不同而对不上。
				total: computeView({ rows }, entries, displayCurrency, exchangeRates),
			};
		}

		/** 测量阶段的占位样式：面板先以隐藏态挂载，量到尺寸后再摆正。 */
		const MEASURE_STYLE = { visibility: "hidden", left: 0, top: 0 };

		/** 面板与视口边缘的最小间距。 */
		const VIEWPORT_MARGIN = 12;

		/**
		 * 计算面板的固定定位坐标。
		 *
		 * 水平以锚点（pill）中线居中，再夹进视口；当面板比可用宽度还宽时以左边距
		 * 为准，宁可右侧溢出也不让左侧跑出屏幕——左边界丢失会让面板无法点击。
		 * 垂直方向贴着锚点上沿往上排。
		 * @param anchor - 锚点的视口矩形。
		 * @param panelWidth - 面板实测宽度。
		 * @param viewport - 视口尺寸。
		 * @returns 可直接写入 `style` 的 `left` / `bottom`。
		 */
		function panelPosition(anchor, panelWidth, viewport) {
			const centered = anchor.left + anchor.width / 2 - panelWidth / 2;
			const maxLeft = viewport.width - panelWidth - VIEWPORT_MARGIN;
			return {
				left: Math.max(VIEWPORT_MARGIN, Math.min(centered, Math.max(VIEWPORT_MARGIN, maxLeft))),
				bottom: Math.max(VIEWPORT_MARGIN, viewport.height - anchor.top + 8),
			};
		}

		/**
		 * 把 pill 的屏幕位置换算成固定定位面板的坐标。
		 *
		 * 面板水平**以 pill 中线居中**，因此必须知道面板自身的宽度，而宽度又由
		 * 内容与当前标签页决定（明细窄、价格设置宽）。做法与官方 stat-dialog 一致：
		 * 面板先以 {@link MEASURE_STYLE} 挂载，测量后再写入最终坐标，避免出现
		 * 一次可见的错位跳动。
		 * @param open - 面板是否打开。
		 * @param anchorRef - pill 的 ref。
		 * @param panelRef - 面板的 ref。
		 * @param revision - 会改变面板宽度的依赖（如当前标签页）。
		 * @returns 固定定位坐标，测量完成前为 null。
		 */
		function useAnchoredPosition(open, anchorRef, panelRef, revision) {
			const [position, setPosition] = useState(null);
			useLayoutEffect(() => {
				if (!open) {
					setPosition(null);
					return;
				}
				const measure = () => {
					const rect = anchorRef.current?.getBoundingClientRect();
					if (rect === undefined || rect === null) return;
					setPosition(panelPosition(
						rect,
						panelRef.current?.offsetWidth ?? 0,
						{ width: window.innerWidth, height: window.innerHeight },
					));
				};
				measure();
				window.addEventListener("resize", measure);
				window.addEventListener("scroll", measure, true);
				// 明细页宽度是 max-content：会话继续跑时模型增多会把面板撑宽，
				// 只看窗口尺寸变化不够，必须盯面板自身的尺寸。
				const observer = typeof ResizeObserver === "function"
					? new ResizeObserver(measure)
					: null;
				if (observer !== null && panelRef.current !== null) observer.observe(panelRef.current);
				return () => {
					window.removeEventListener("resize", measure);
					window.removeEventListener("scroll", measure, true);
					observer?.disconnect();
				};
			}, [open, anchorRef, panelRef, revision]);
			return position;
		}

		/**
		 * 事件目标是否落在给定的任一根节点内。
		 *
		 * 面板经 portal 渲染到 `document.body`，不在锚点的 DOM 子树里，因此
		 * 「点击外部关闭」必须同时把锚点和面板都当成内部，否则面板里的每一次
		 * 点击（标签切换、输入、按钮）都会先把它关掉。
		 * @param target - 事件目标。
		 * @param roots - 需要视为内部的 ref 列表。
		 * @returns 目标落在任一根节点内时为 true。
		 */
		function isInsideRoots(target, roots) {
			if (target === null || target === undefined) return false;
			for (const root of roots) {
				const node = root?.current;
				if (node === null || node === undefined) continue;
				if (typeof node.contains === "function" && node.contains(target)) return true;
			}
			return false;
		}

		/**
		 * 打开期间监听外部点击与 Escape。
		 *
		 * 面板经 portal 渲染到 `document.body`，不在锚点的 DOM 子树里，因此
		 * 「点击外部关闭」必须同时把锚点和面板都当成内部，否则面板里的每一次
		 * 点击（标签切换、输入、按钮）都会先把它关掉。
		 *
		 * `overlayRef` 记录面板内当前展开的候选列表数量。这些列表由 Menu 自己
		 * portal 到 body 并自行处理外部点击，面板必须在这期间让位，否则选中一个
		 * 候选的那次点击会先把整个面板关掉。
		 * @param open - 面板是否打开。
		 * @param onClose - 关闭回调。
		 * @param roots - 需要视为内部的 ref 列表。
		 * @param overlayRef - 面板内展开的浮层计数。
		 */
		/**
		 * Escape 是否应当关闭面板。
		 *
		 * 面板内的下拉浮层（Menu）自己也监听 document 上的 Escape；浮层展开时把这次
		 * 按键让给它，否则一次 Escape 会同时收起浮层和面板。
		 * @param overlayCount - 面板内当前展开的浮层数量。
		 * @returns 是否关闭面板。
		 */
		function shouldDismissOnEscape(overlayCount) {
			return (overlayCount ?? 0) === 0;
		}

		function useDismiss(open, onClose, roots, overlayRef) {
			useEffect(() => {
				if (!open) return;
				const onPointerDown = (event) => {
					if ((overlayRef?.current ?? 0) > 0) return;
					if (isInsideRoots(event.target, roots)) return;
					onClose();
				};
				const onKeyDown = (event) => {
					if (event.key !== "Escape") return;
					// 浮层展开时把 Escape 让给浮层（见 shouldDismissOnEscape）。
					if (!shouldDismissOnEscape(overlayRef?.current)) return;
					onClose();
				};
				document.addEventListener("pointerdown", onPointerDown);
				document.addEventListener("keydown", onKeyDown);
				return () => {
					document.removeEventListener("pointerdown", onPointerDown);
					document.removeEventListener("keydown", onKeyDown);
				};
			}, [open, onClose, roots, overlayRef]);
		}

		/**
		 * 每秒推进一次的当前时间戳。
		 *
		 * `active` 为假时不挂计时器：统一单价的会话没有倒计时可显示，让胶囊每秒
		 * 重渲染纯属浪费。
		 * @param active - 是否需要持续走时。
		 * @returns 最近一次的当前时间戳。
		 */
		function useNow(active) {
			const [now, setNow] = useState(() => Date.now());
			useEffect(() => {
				if (!active) return;
				setNow(Date.now());
				const timer = setInterval(() => setNow(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [active]);
			return now;
		}

		//#endregion

		//#region 费用明细
		/**
		 * 一个模型卡片：默认收敛成「模型 · 总 token · 费用」，展开后才是分桶明细。
		 *
		 * 收敛时保留**警示**徽章（未记录时段、未配置价格）：它们关乎账单准不准，
		 * 不该藏在一次点击之后。中性的身份徽章（区分峰谷、通配条目）随明细一起收起，
		 * 因为它们只是补充说明，不构成「必须现在就知道」的信息。
		 * @param props.item - 聚合后的模型行（`tokens` / `buckets` / `amounts` / `amount` / `priced` / `entry` / `flatTokens`）。
		 * @param props.currency - 视图的展示币种，作条目币种的兜底。
		 * @param props.expanded - 是否展开分桶明细。
		 * @param props.onToggle - 切换展开。
		 * @param props.t - 本地化函数。
		 */
		function ModelCard({ item, currency, t, expanded, onToggle }) {
			const rows = BUCKETS.filter((bucket) => bucket !== "cacheWrite" || item.buckets[bucket] > 0);
			const split = item.priced && item.entry !== null && item.entry.prices.offPeak !== undefined;
			const flatWarn = split && item.flatTokens > 0;
			// 徽章先收成数组再决定要不要渲染外层：空的 `display:inline-flex` 容器照样
			// 会生成一个行盒，折叠态下那就是卡片底部一整块空白，还会让表头看着没居中。
			const badges = [
				expanded && split ? el("span", { key: "split", className: S.badge }, t("detail.tariffSplit")) : null,
				// 条目现在有峰谷价，却仍有「折叠时没判定过时段」的用量：那段历史
				// 是在价目表补齐之前折叠的，按高峰价计，必须说出来。折叠态也显示。
				flatWarn
					? el("span", { key: "flat", className: S.badge, "data-warn": "true" }, t("detail.flatBadge", { tokens: formatCompactTokens(item.flatTokens) }))
					: null,
				expanded && item.priced && item.entry !== null && item.entry.provider === "*"
					? el("span", { key: "wildcard", className: S.badge }, t("detail.wildcard"))
					: null,
				item.priced ? null : el("span", { key: "noprice", className: S.badge, "data-warn": "true" }, t("detail.noPrice")),
			].filter(badge => badge !== null);
			return el("div", { className: S.card, "data-expanded": expanded ? "true" : undefined },
				el("button", {
					type: "button",
					className: S.cardToggle,
					"aria-expanded": expanded ? "true" : "false",
					"aria-label": t("detail.toggleModel", { model: item.model }),
					onClick: onToggle,
				},
					el("span", { className: S.cardCaret, "data-collapsed": expanded ? undefined : "true" },
						icon(IconChevronDown)),
					el("span", { className: S.model, title: item.model }, item.model),
					el("span", { className: S.cardTokens }, t("detail.cardTokens", { tokens: formatCompactTokens(item.tokens) })),
					el("span", {
						className: S.cardAmount,
						"data-unpriced": item.priced ? undefined : "true",
					}, item.priced ? formatPreciseMoney(item.amount, item.currency ?? currency) : t("detail.unpriced")),
				),
				expanded
					? el("div", { className: S.rows },
						rows.flatMap((bucket) => [
							el("span", { key: bucket + "-l", className: S.rowLabel }, t("bucket." + bucket)),
							el("span", { key: bucket + "-n", className: S.rowTokens }, formatTokens(item.buckets[bucket])),
							el("span", { key: bucket + "-c", className: S.rowCost },
								item.priced ? formatPreciseMoney(item.amounts[bucket], item.currency ?? currency) : "—"),
						]),
					)
					: null,
				badges.length === 0 ? null : el("div", { className: S.badges }, badges),
			);
		}

		/** 费用明细视图。 */
		/**
		 * 一个子代理的用量卡片：折叠时只给「标签 + 总 token + 费用」，展开才列出它
		 * 自己按供应商/模型的明细。
		 *
		 * 复用与模型卡片相同的类名与结构，因此外观、折叠行为、警示徽章都一致；子代理
		 * 与主会话用的是同一套 {@link computeView}，所以这里的数字与合计口径相同。
		 * @param props.child - {@link subagentViews} 给出的一项。
		 * @param props.currency - 展示币种（子代理没有自己的展示币种）。
		 * @param props.expanded - 是否展开明细。
		 * @param props.onToggle - 折叠开关。
		 * @param props.t - 本地化函数。
		 */
		function SubagentCard({ child, currency, expanded, onToggle, t }) {
			const view = child.view;
			const badges = [
				view !== null && view.unpricedCount > 0
					? el("span", { key: "noprice", className: S.badge, "data-warn": "true" }, t("detail.noPrice"))
					: null,
				// 这一行的数字包含该子代理自己派生的孙代（端点递归收集）：不说明的话
				// 用户会以为只统计了直接子代理本身。
				child.descendants > 0
					? el("span", { key: "nested", className: S.badge }, t("subagents.nested", { count: child.descendants }))
					: null,
			].filter(badge => badge !== null);
			return el("div", { className: S.card, "data-expanded": expanded ? "true" : undefined },
				el("button", {
					type: "button",
					className: S.cardToggle,
					"aria-expanded": expanded ? "true" : "false",
					"aria-label": t("subagents.toggle", { label: child.label }),
					onClick: onToggle,
				},
					el("span", { className: S.cardCaret, "data-collapsed": expanded ? undefined : "true" },
						icon(IconChevronDown)),
					el("span", { className: S.model, title: child.label }, child.label),
					el("span", { className: S.cardTokens },
						view === null
							? t("subagents.unreadable")
							: t("detail.cardTokens", { tokens: formatCompactTokens(view.tokens) })),
					el("span", {
						className: S.cardAmount,
						"data-unpriced": view === null || !view.totals.length ? "true" : undefined,
					}, view === null
						? t("subagents.unreadable")
						// 空数组 = 没产生用量，是确凿的 0，不是「读不到」。
						: child.empty
							? t("subagents.noUsage")
							: (view.unpricedCount > 0 && view.totals.length === 0
								? t("detail.unpriced")
								: [totalsText(view, false), convertedText(view, true)]
									.filter(part => part !== null)
									.join(" "))),
				),
				// 展开后按供应商分组列出该子代理自己的模型；这里不再嵌套可折叠的模型
				// 卡片，因为这一层已经是「明细」，再折一层只会多一次点击。
				expanded && view !== null
					? el("div", { className: S.rows },
						view.groups.flatMap(group => [
							el("span", { key: group.provider + "-p", className: S.rowLabel }, group.provider),
							el("span", { key: group.provider + "-t", className: S.rowTokens }, formatCompactTokens(group.tokens)),
							el("span", { key: group.provider + "-c", className: S.rowCost },
								[totalsText(group, false), convertedText(group, true)]
									.filter(part => part !== null)
									.join(" ") || t("detail.unpriced")),
						]),
					)
					: null,
				badges.length === 0 ? null : el("div", { className: S.badges }, badges),
			);
		}

		/**
		 * 搜索行的金额文本：已定价部分多币种并列 + 折算合计；未定价次数如实说明。
		 * @param searches - auxViews 的 searches。
		 * @param displayCurrency - 展示币种。
		 * @param exchangeRates - 汇率表。
		 * @param t - 本地化函数。
		 * @returns 文本。
		 */
		function auxSearchCostText(searches, displayCurrency, exchangeRates, t) {
			const parts = [];
			if (searches.priced > 0) {
				const money = [totalsText(searches.summary, true), convertedText(searches.summary, true)]
					.filter((part) => part !== null && part !== "")
					.join(" ");
				parts.push(money !== "" ? money : formatMoney(0, displayCurrency));
			}
			if (searches.unpriced > 0) {
				parts.push(searches.priced > 0
					? t("detail.auxSearchUnpriced", { count: searches.unpriced })
					: t("detail.auxSearchNoPrice"));
			}
			return parts.length === 0 ? t("detail.auxSearchNoPrice") : parts.join(" · ");
		}

		function FeeDetail({ view, subagents, total: combined, exchangeRates, t, pricingError, onConfigure, aux }) {
			// 已展开分桶明细的模型，键为 `provider\u0000model`。**默认全部收起**：
			// 一个会话里往往十几个模型，先摆出「模型 + 总 token + 费用」，要看细节
			// 再展开——面板打开时应当先能一眼扫完总额。
			const [expandedModels, setExpandedModels] = useState(() => new Set());
			const [expandedChildren, setExpandedChildren] = useState(() => new Set());
			const toggleModel = (key) => setExpandedModels((previous) => {
				const next = new Set(previous);
				if (next.has(key)) next.delete(key);
				else next.add(key);
				return next;
			});
			const toggleChild = (id) => setExpandedChildren((previous) => {
				const next = new Set(previous);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				return next;
			});
			// 合计（含子代理）与「本会话自己的分组」是两件事：前者进总额，后者列明细，
			// 否则子代理的钱会在供应商分组里再出现一次。
			const total = combined ?? view;
			const cards = subagents?.cards ?? [];
			const hasAux = aux !== undefined && aux !== null && (aux.purposes.length > 0 || aux.searches.total > 0);
			if (view.groups.length === 0 && cards.length === 0 && !hasAux) {
				// 空面板也要说清楚「为什么没有数字」：本会话确实没用量时，子代理接口
				// 失败或读不到才是最可能的原因，旧实现只显示「还没有产生计费用量」，
				// 把真正的错误吞掉了。
				return el("div", null,
					pricingError === null ? null : el("p", { className: S.error }, pricingError),
					subagents?.error !== null && subagents?.error !== undefined
						? el("p", { className: S.error }, t("subagents.error", { message: subagents.error }))
						: null,
					subagents?.missing > 0
						? el("p", { className: S.note }, t("subagents.missing", { count: subagents.missing }))
						: null,
					el("p", { className: S.empty }, t("detail.empty")),
				);
			}
			return el("div", null,
				pricingError === null ? null : el("p", { className: S.error }, pricingError),
				el("div", { className: S.total },
					el("div", null,
						el("div", { className: S.totalLabel }, t(cards.length === 0
						? (hasAux ? "detail.totalLabelWithAux" : "detail.totalLabel")
						: (hasAux ? "detail.totalLabelWithSubagentsAndAux" : "detail.totalLabelWithSubagents"))),
						el("div", { className: S.totalExact }, t("detail.totalExact", { value: totalsText(total, true), tokens: formatTokens(total.tokens) })),
					),
					// 配了汇率就把折算后的单一合计数当主数字，外币原值仍在下一行并列可见。
					el("div", { className: S.totalValue }, convertedText(total, false) ?? totalsText(total, false)),
				),
				// 子代理读不到用量时说清楚少算了多少：这些钱不在总额里，不能装作没有。
				subagents?.missing > 0
					? el("p", { className: S.note }, t("subagents.missing", { count: subagents.missing }))
					: null,
				// 端点按 64 个 id 截断；被截掉的子代理既没有卡片也不在 missing 里，
				// 必须单独说明，否则用户会以为已经算全了。
				subagents?.truncated > 0
					? el("p", { className: S.note }, t("subagents.truncated", { count: subagents.truncated }))
					: null,
				subagents?.error !== null && subagents?.error !== undefined
					? el("p", { className: S.note }, t("subagents.error", { message: subagents.error }))
					: null,
				total.unpricedCount > 0
					? el("p", { className: S.note },
						t("detail.unpricedNote", { count: total.unpricedCount }),
						el(Button, { variant: "outline", size: "sm", onClick: onConfigure, style: { marginLeft: "8px" } }, t("detail.configure")))
					: null,
				// 有外币时永远说清楚现在是什么状况：折算过的写明汇率，没配汇率的写明哪些没算进来。
				total.mixedCurrency
					? el("p", { className: S.note },
						total.missingRates.length > 0
							? t("detail.missingRate", {
								value: total.missingRates
									.map(code => formatPreciseMoney(total.byCurrency[code], code))
									.join(t("editor.listSeparator")),
								codes: total.missingRates.join(t("editor.listSeparator")),
							})
							: t("detail.convertedNote", { rates: ratesText(exchangeRates, total.currency) }))
					: null,
				total.flatTokens > 0
					? el("p", { className: S.note }, t("detail.flatNote", { tokens: formatTokens(total.flatTokens) }))
					: null,
				view.groups.map((group) => el("div", { key: group.provider, className: S.group },
					el("div", { className: S.groupHead },
						el("span", { className: S.groupName }, group.provider),
						el("span", { className: S.groupMeta }, t("detail.groupMeta", {
							tokens: formatCompactTokens(group.tokens),
							// 供应商行与总计说同一件事：各币种并列，配了汇率再给折算合计。
							value: [totalsText(group, true), convertedText(group, true)]
								.filter(part => part !== null)
								.join(" "),
						})),
					),
					group.models.map((item) => {
						const key = group.provider + "\u0000" + item.model;
						return el(ModelCard, {
							key: item.model,
							item,
							currency: view.currency,
							t,
							expanded: expandedModels.has(key),
							onToggle: () => toggleModel(key),
						});
					}),
				)),
				// 子代理单独成组：它们的用量属于本会话的开销，但按供应商并进上面那些分组
				// 会让人分不清「我自己用的」和「子代理用的」。
				(aux !== undefined && aux !== null && (aux.purposes.length > 0 || aux.searches.total > 0))
					? el("div", { className: S.group, "data-aux": "true" },
						el("div", { className: S.groupHead },
							el("span", { className: S.groupName }, t("detail.auxTitle")),
						),
						aux.purposes.map((item) => el("div", { key: item.purpose, className: S.rows },
							el("span", { className: S.rowLabel }, t(AUX_PURPOSE_LABEL[item.purpose] ?? "detail.auxOther", { purpose: item.purpose })),
							el("span", { className: S.rowTokens }, t("detail.auxCalls", { count: item.calls }) + " · " + formatCompactTokens(item.view.tokens)),
							el("span", { className: S.rowCost }, [totalsText(item.view, true), convertedText(item.view, true)].filter((part) => part !== null).join(" ") || t("detail.unpriced")),
						)),
						aux.searches.total > 0
							? el("div", { key: "search", className: S.rows },
								el("span", { className: S.rowLabel }, t("detail.auxSearch")),
								el("span", { className: S.rowTokens }, t("detail.auxCalls", { count: aux.searches.total })),
								el("span", { className: S.rowCost }, auxSearchCostText(aux.searches, view.currency, exchangeRates, t)),
							)
							: null,
					)
					: null,
				cards.length === 0 ? null : el("div", { className: S.group, "data-subagents": "true" },
					el("div", { className: S.groupHead },
						el("span", { className: S.groupName }, t("subagents.title", { count: cards.length })),
						el("span", { className: S.groupMeta }, t("detail.groupMeta", {
							// 取子代理合计视图：`subagentViews` 回的是 `total`，没有 `tokens`
							// 字段——早先这里取错键，组标题显示成 `NaNM`。
							tokens: formatCompactTokens(subagents.total.tokens),
							value: [totalsText(subagents.total, true), convertedText(subagents.total, true)]
								.filter(part => part !== null)
								.join(" "),
						})),
					),
					cards.map((child) => el(SubagentCard, {
						key: child.id,
						child,
						currency: view.currency,
						t,
						expanded: expandedChildren.has(child.id),
						onToggle: () => toggleChild(child.id),
					})),
				),
			);
		}

		//#endregion

		//#region 价格编辑器
		/** 星期标签，索引与 `Date.getDay()` 一致。 */
		const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

		/**
		 * 新建条目的默认形状：默认不分峰谷。
		 *
		 * 不预设 `schedule`：新条目只填一条统一单价，强绑一个峰谷规则会让用户
		 * 在没填空闲价的情况下白得一个用不上的规则。用户勾选「区分峰谷」时
		 * 才由 {@link toggleSplit} 关联规则。
		 */
		function blankEntry() {
			return {
				id: "custom-" + Math.random().toString(36).slice(2, 10),
				provider: "deepseek-official",
				model: "",
				currency: DEFAULT_CURRENCY,
				schedule: null,
				prices: {
					peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
				},
			};
		}

		/** 深拷贝一个条目，避免编辑器直接改写 store 里的冻结对象。 */
		function cloneEntry(entry) {
			return {
				id: entry.id,
				provider: entry.provider,
				model: entry.model,
				currency: entry.currency,
				schedule: entry.schedule === null || entry.schedule === undefined ? null : entry.schedule,
				note: entry.note,
				source: entry.source,
				prices: {
					peak: { ...entry.prices.peak },
					...(entry.prices.offPeak === undefined ? {} : { offPeak: { ...entry.prices.offPeak } }),
				},
			};
		}

		/**
		 * 把用户文件的条目与调度装载成编辑草稿。
		 *
		 * **必须传原始层**（`file.rawEntries`），不能传归一化层：host 归一化时会把
		 * `schedule: "my-peak"` 展开成内联对象，拿它当草稿会让命名引用每次往返都被
		 * 改写成新的 `inline-N` 副本，同一条规则按条目数复制，且 `schedules` 里真正
		 * 被引用的名字被逐个丢弃。原始层不存在时（旧 host）退回归一化层。
		 * @param file - 端点的 `file` 段落。
		 * @returns `{ entries, schedules }` 编辑草稿。
		 */
				function adoptFileLayer(file) {
			const source = file?.rawEntries ?? file?.entries;
			return { ...adoptPricing(source, file?.schedules), searchPrices: cloneSearchPrices(file?.searchPrices) };
		}

		/** 拷贝文件层的搜索单价（浅一层，避免草稿改动原对象）。 */
		function cloneSearchPrices(value) {
			const result = {};
			for (const [provider, price] of Object.entries(value ?? {})) {
				if (price !== null && typeof price === "object") result[provider] = { amount: price.amount, currency: price.currency };
			}
			return result;
		}

		/**
		 * 把条目与调度装载成编辑草稿。
		 *
		 * 内联调度对象无法在下拉框里表达，因此为它生成一个命名规则并让条目改为
		 * 引用该名字，用户仍能在界面上编辑它，而不是在保存时悄悄丢掉。两种条目
		 * 不做这个提升：命名引用已经可以直接编辑；没有空闲价的条目用不到峰谷
		 * 判定，提升只会凭空造出一个 `inline-N` 规则。
		 * @param fileEntries - 用户文件条目（优先原始层）。
		 * @param fileSchedules - 用户文件的命名调度表。
		 * @returns `{ entries, schedules }`。
		 */
		/**
		 * 按 host 的归一化规则补齐条目缺省值。
		 *
		 * host 把 `provider`、`currency` 与价格桶都当作「可选 + 默认值」
		 * （`normalizeEntry`：provider 缺省 `*`、currency 缺省 `CNY`、桶缺省 0），
		 * 因此 `{"id":"x","model":"m","prices":{"peak":{"input":1}}}` 是**合法**文件。
		 * 但编辑器草稿取的是原始层，缺字段会变成 `undefined`：只读卡片显示
		 * `undefined / m`，保存时 `entry.provider.trim()` 抛 TypeError，且旧实现把
		 * 本地拦截放在 try 之外——`busy` 永远停在 true，按钮卡在「保存中…」。
		 * 这里补齐默认值，让 host 接受的合法文件在 UI 里也能正常编辑与保存。
		 * @param entry - 原始层条目（已 clone）。
		 * @returns 补齐默认值后的条目。
		 */
		function withHostDefaults(entry) {
			const prices = entry.prices !== null && typeof entry.prices === "object" ? entry.prices : {};
			const fillBuckets = (block) => {
				const source = block !== null && typeof block === "object" ? block : {};
				return {
					input: source.input ?? 0,
					cacheRead: source.cacheRead ?? 0,
					cacheWrite: source.cacheWrite ?? 0,
					output: source.output ?? 0,
				};
			};
			const next = {
				...entry,
				provider: typeof entry.provider === "string" && entry.provider !== "" ? entry.provider : "*",
				currency: typeof entry.currency === "string" && entry.currency !== "" ? entry.currency : DEFAULT_CURRENCY,
				schedule: entry.schedule === undefined ? null : entry.schedule,
				prices: { peak: fillBuckets(prices.peak) },
			};
			if (prices.offPeak !== undefined && prices.offPeak !== null) next.prices.offPeak = fillBuckets(prices.offPeak);
			return next;
		}

		function adoptPricing(fileEntries, fileSchedules) {
			const schedules = { ...(fileSchedules ?? {}) };
			const entries = (fileEntries ?? []).map((entry) => {
				const clone = withHostDefaults(cloneEntry(entry));
				if (clone.schedule === null || typeof clone.schedule === "string") return clone;
				if (clone.prices.offPeak === undefined) return { ...clone, schedule: null };
				let index = Object.keys(schedules).length + 1;
				let name = "inline-" + index;
				while (schedules[name] !== undefined) name = "inline-" + (++index);
				schedules[name] = clone.schedule;
				return { ...clone, schedule: name };
			});
			return { entries, schedules };
		}

		/** 新建调度规则的默认形状（与内置 DeepSeek 规则一致，便于直接改）。 */
		function blankSchedule() {
			return {
				timezone: "Asia/Shanghai",
				peakDays: [1, 2, 3, 4, 5],
				peakWindows: [["09:00", "12:00"], ["14:00", "18:00"]],
			};
		}

		/** 运行时无法枚举货币时的回退列表。 */
		const FALLBACK_CURRENCIES = ["CNY", "USD", "EUR", "JPY", "HKD", "GBP", "KRW", "SGD", "AUD", "CAD", "CHF", "TWD"];

		/** 运行时无法枚举时区时的回退列表。 */
		const FALLBACK_TIMEZONES = [
			"UTC", "Asia/Shanghai", "Asia/Hong_Kong", "Asia/Taipei", "Asia/Tokyo", "Asia/Seoul",
			"Asia/Singapore", "Asia/Bangkok", "Asia/Kolkata", "Asia/Dubai",
			"Europe/London", "Europe/Paris", "Europe/Berlin", "Europe/Moscow",
			"America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Sao_Paulo",
			"Australia/Sydney", "Pacific/Auckland",
		];

		/** 可用时区列表，惰性求值一次。 */
		let timezoneList = null;

		/** 时区 → 当前 UTC 偏移（分钟）；惰性填充，`null` 表示无法解析。 */
		const timezoneOffsets = new Map();

		/**
		 * 取某时区当前的 UTC 偏移（分钟）。
		 *
		 * 偏移随夏令时变化，因此按调用时刻计算；结果缓存到会话结束，
		 * 一次枚举 400 余个时区约 30ms，只在首次排序与渲染标签时付出。
		 * @param zone - IANA 时区名。
		 * @returns 相对 UTC 的分钟偏移，无法解析时为 null。
		 */
		/**
		 * 相对 UTC 的分钟偏移。
		 * @param zone - IANA 时区名。
		 * @param at - 计算偏移的时刻，默认现在。偏移随夏令时变化，传固定时刻才能在测试里
		 *   得到确定结果（纽约七月 GMT-4、一月 GMT-5）；传了 `at` 时不走缓存。
		 * @returns 相对 UTC 的分钟偏移，无法解析时为 null。
		 */
		function timezoneOffsetMinutes(zone, at) {
			if (at === undefined && timezoneOffsets.has(zone)) return timezoneOffsets.get(zone);
			let minutes = null;
			try {
				const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(at ?? new Date());
				const name = parts.find(part => part.type === "timeZoneName")?.value ?? "";
				const match = /GMT([+-])(\d{1,2}):(\d{2})/.exec(name);
				if (match === null) minutes = name === "GMT" ? 0 : null;
				else minutes = (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
			} catch {
				minutes = null;
			}
			if (at === undefined) timezoneOffsets.set(zone, minutes);
			return minutes;
		}

		/**
		 * 取按 UTC 偏移升序排列的可用时区列表，惰性求值一次。
		 *
		 * ICU 的枚举是字母序，跨时区查找时很别扭；这里改为按偏移排列，
		 * 同一偏移内按名字排序并让 `UTC` 居首，便于按「差几个小时」定位。
		 * 运行时不提供枚举时退回常见时区，同样按偏移排列。
		 */
		function supportedTimezones() {
			if (timezoneList === null) {
				let zones;
				try {
					// ICU 的枚举里没有裸 `UTC`（只有 Etc/UTC 之类），但它是合法的
					// 时区标识且最常用，因此显式加入。
					zones = typeof Intl.supportedValuesOf === "function"
						? ["UTC", ...Intl.supportedValuesOf("timeZone")]
						: FALLBACK_TIMEZONES;
				} catch {
					zones = FALLBACK_TIMEZONES;
				}
				timezoneList = [...new Set(zones)].sort((a, b) => {
					const diff = (timezoneOffsetMinutes(a) ?? 0) - (timezoneOffsetMinutes(b) ?? 0);
					if (diff !== 0) return diff;
					if (a === "UTC") return -1;
					if (b === "UTC") return 1;
					return a.localeCompare(b);
				});
			}
			return timezoneList;
		}

		/**
		 * 把分钟偏移格式化成 `GMT+8` / `GMT-4` / `GMT+5:30`。
		 *
		 * 单独抽出来是因为它是纯函数：时区选项文本依赖**当前时刻**（夏令时会让
		 * 纽约在 GMT-4 与 GMT-5 之间切换），早期把 `GMT-4` 写进断言，于是每年
		 * 11 月至次年 3 月发布闸门必红。现在文本拼装与断言都走这一个函数。
		 * @param minutes - 相对 UTC 的分钟偏移。
		 * @returns 形如 `GMT+8`、`GMT-5`、`GMT+5:30` 的文本。
		 */
		function formatUtcOffset(minutes) {
			const sign = minutes < 0 ? "-" : "+";
			const absolute = Math.abs(minutes);
			const hours = Math.floor(absolute / 60);
			const rest = absolute % 60;
			return "GMT" + sign + hours + (rest === 0 ? "" : ":" + String(rest).padStart(2, "0"));
		}

		/** 时区选项文本：名字加当前 UTC 偏移，便于辨认。 */
		function timezoneLabel(zone) {
			const minutes = timezoneOffsetMinutes(zone);
			if (minutes === null) return zone;
			return zone + " (" + formatUtcOffset(minutes) + ")";
		}

		/** 货币代码列表，惰性求值一次；`CNY` 排首位，其余按代码排序。 */
		let currencyList = null;

		/** 取 ISO 4217 货币代码列表；运行时不提供枚举时退回常见币种。 */
		function supportedCurrencies() {
			if (currencyList === null) {
				try {
					const list = typeof Intl.supportedValuesOf === "function"
						? Intl.supportedValuesOf("currency")
						: FALLBACK_CURRENCIES;
					currencyList = [...new Set([DEFAULT_CURRENCY, ...list])];
				} catch {
					currencyList = [...new Set([DEFAULT_CURRENCY, ...FALLBACK_CURRENCIES])];
				}
			}
			return currencyList;
		}

		/** 币种选项：文件里的自定义代码会补进列表，避免选择时被丢掉。 */
		function currencyOptions(current) {
			const list = supportedCurrencies();
			return current === "" || list.includes(current) ? list : [current, ...list];
		}

		/** 币种选项文本：代码加本地化名称，便于辨认。 */
		function currencyLabel(code) {
			if (currencyNames.has(code)) return currencyNames.get(code);
			let label = code;
			try {
				const name = new Intl.DisplayNames(undefined, { type: "currency" }).of(code);
				if (name !== undefined && name !== code) label = code + " " + name;
			} catch {
				label = code;
			}
			currencyNames.set(code, label);
			return label;
		}

		/**
		 * 法定节假日下拉框。
		 *
		 * 选项来自 host 随快照发来的 `holidaySets`（源自 `data/cn-holidays.json`），
		 * 因此界面里只可能选到真实存在的集合——手写文件写错名字才会被 host 拒绝。
		 * 值是集合名而不是日期数组：草稿走原始层，落盘时保持名字，改一年数据只需
		 * 换配置文件。
		 */
		function HolidaySelect({ value, holidaySets, onChange, t }) {
			const sets = holidaySets ?? {};
			// 文件里写了个当前数据没有的集合名时补进选项，避免一编辑就把它丢掉。
			const keys = Object.keys(sets);
			const options = value !== undefined && value !== null && value !== "" && !keys.includes(value)
				? [value, ...keys]
				: keys;
			return el("select", {
				className: S.select,
				value: value ?? "",
				onChange: (event) => onChange(event.target.value === "" ? undefined : event.target.value),
			},
				el("option", { value: "" }, t("editor.holidaysNone")),
				options.map(key => el("option", { key, value: key }, sets[key]?.name ?? key)),
			);
		}

		/** 时区下拉框；文件里的自定义时区会补进选项，避免选择时被丢掉。 */		function TimezoneSelect({ value, onChange }) {
			const options = useMemo(() => {
				const list = supportedTimezones();
				return list.includes(value) ? list : [value, ...list];
			}, [value]);
			return el("select", {
				className: S.select,
				value,
				onChange: (event) => onChange(event.target.value),
			}, options.map(zone => el("option", { key: zone, value: zone }, timezoneLabel(zone))));
		}

		/**
		 * 把价格草稿转成可展示的数字。
		 *
		 * 编辑器里的草稿是字符串（可能是「1.」这样的中间态），而内置条目来自
		 * host，本来就是数字。展示层两者都要能吃下，非法值返回 null 由调用方
		 * 显示占位符，而不是把 NaN 印到界面上。
		 * @param raw - 价格草稿。
		 * @returns 有限非负数字，或 null。
		 */
		function priceNumber(raw) {
			if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
			const text = String(raw ?? "").trim();
			if (text === "") return null;
			const value = Number(text);
			return Number.isFinite(value) && value >= 0 ? value : null;
		}

		/**
		 * 单价表格：列是四个计费桶，行是高峰与空闲；条目没有空闲价时只有一行。
		 */
		function PriceTable({ entry, t }) {
			const rows = entry.prices.offPeak === undefined
				? [["editor.tariffFlat", entry.prices.peak]]
				: [["editor.tariffPeak", entry.prices.peak], ["editor.tariffOffPeak", entry.prices.offPeak]];
			return el("div", { className: S.priceTable },
				el("span", { className: S.priceHead }, ""),
				BUCKETS.map(bucket => el("span", { key: bucket, className: S.priceHead }, t("bucket." + bucket))),
				rows.flatMap(([labelKey, prices]) => [
					el("span", { key: labelKey + "-label", className: S.priceRowLabel }, t(labelKey)),
					...BUCKETS.map((bucket) => {
						const value = priceNumber(prices[bucket]);
						return el("span", {
							key: labelKey + "-" + bucket,
							className: S.priceValue,
						}, value === null ? t("editor.invalidPriceShort") : formatUnitPrice(value, entry.currency));
					}),
				]),
			);
		}

		/**
		 * 把新条目放到列表最前面。
		 *
		 * 追加到末尾的话，条目一多，用户点完「新增条目」还得往下滚才能找到那个刚出现
		 * 的编辑框——而它的 provider / model 都是空的，本来就该在最显眼处填写。
		 *
		 * 顺序同时决定同优先级通配条目的匹配顺序（`matchEntry` 里先出现的胜出），
		 * 因此排在最前也符合「刚加的优先」这一直觉。
		 * @param entries - 现有条目。
		 * @param fresh - 新条目。
		 * @returns 新条目在首位的新数组。
		 */
		function prependEntry(entries, fresh) {
			return [fresh, ...entries];
		}

		/**
		 * 按码位比较两段文本，忽略大小写差异。
		 *
		 * 用码位而不是 `localeCompare`：列表顺序不该随运行环境的 locale 变化，否则
		 * 同一份配置在两台机器上看到的顺序会不一样。大小写相同时按原串比较收尾，
		 * 保证全序稳定。
		 * @param left - 左值。
		 * @param right - 右值。
		 * @returns 负数、0 或正数。
		 */
		function compareText(left, right) {
			const a = String(left ?? "");
			const b = String(right ?? "");
			const lowerA = a.toLowerCase();
			const lowerB = b.toLowerCase();
			if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
			return a === b ? 0 : (a < b ? -1 : 1);
		}

		/**
		 * 条目列表的展示顺序：先供应商，再模型名，最后币种。
		 *
		 * 币种收尾是为了让「同供应商同模型、不同币种」这两条也有确定顺序。
		 * @param left - `{ entry, index }`。
		 * @param right - `{ entry, index }`。
		 * @returns 比较结果。
		 */
		function compareEntryItems(left, right) {
			return compareText(left.entry.provider, right.entry.provider)
				|| compareText(left.entry.model, right.entry.model)
				|| compareText(left.entry.currency, right.entry.currency)
		}

		/**
		 * 条目列表的展示视图：按供应商、模型名排序后分组。
		 *
		 * **排序只用于展示**：底层数组的顺序决定同优先级通配条目的匹配顺序
		 * （`matchEntry` 里先出现的胜出），因此这里排的是副本。每项都带着它在原始
		 * 数组里的下标，编辑与删除仍按下标回写，排序与折叠都不改变数据结构。
		 *
		 * 空 `provider`（刚新增、还没填的条目）按码位排在所有非空值之前，因此它会
		 * 落在列表最前面——正合「新条目在第一条」的预期。
		 * @param entries - 条目数组。
		 * @returns `[{ provider, items: [{ entry, index }] }]`。
		 */
		function entryGroups(entries) {
			const sorted = entries
				.map((entry, index) => ({ entry, index }))
				.sort(compareEntryItems)
			const groups = new Map();
			for (const item of sorted) {
				const provider = item.entry.provider ?? "";
				const group = groups.get(provider) ?? { provider, items: [] };
				group.items.push(item);
				groups.set(provider, group);
			}
			return [...groups.values()];
		}

		/**
		 * 一个供应商分组在 React 里的 key。
		 *
		 * 默认就是 provider 本身——但**正在输入 provider 时那个值每击一键都在变**：
		 * key 一变，React 会把整棵子树拆掉重建，输入框于是失焦（表单里的草稿状态
		 * 也跟着丢）。所以「含正在编辑的条目」的分组改用条目 id 作键：它不随输入
		 * 变化，子树因此原地复用，光标和草稿都留在原处。
		 * @param provider - 分组的 provider 值。
		 * @param editingId - 该组里正在编辑的条目 id，没有则为 undefined。
		 * @returns 稳定的 key。
		 */
		function providerGroupKey(provider, editingId) {
			return editingId === undefined ? provider : "\u0000editing\u0000" + editingId;
		}

		/**
		 * 渲染用的分组列表：分组、排序，并附上每组稳定的 React key。
		 *
		 * 渲染与测试都走这个函数，因此「key 不随输入变化」这条不变量的断言覆盖的是
		 * 真实渲染路径，而不是一个只在测试里成立的旁路。
		 * @param entries - 条目数组。
		 * @param editingIds - 正在编辑的条目 id 集合。
		 * @returns `[{ key, provider, items, editingId }]`，`editingId` 是该组里正在编辑的条目 id。
		 */
		function entryGroupList(entries, editingIds) {
			return entryGroups(entries).map(({ provider, items }) => {
				const editingId = items.find(({ entry }) => editingIds.has(entry.id))?.entry.id;
				return { key: providerGroupKey(provider, editingId), provider, items, editingId };
			});
		}

		/**
		 * 一个可折叠的供应商分组。
		 *
		 * 表头是整宽的按钮而不是一个纯装饰的标题：折叠是交互，得能用键盘触发，
		 * 因此 `aria-expanded` 与实际展开状态始终一致。
		 * @param props.provider - 供应商 id；空串表示还没填。
		 * @param props.count - 该供应商下的条目数。
		 * @param props.collapsed - 是否折叠。
		 * @param props.onToggle - 切换折叠。
		 * @param props.children - 展开后的内容。
		 * @param props.t - 本地化函数。
		 */
		function ProviderGroup({ provider, count, collapsed, onToggle, children, t }) {
			return el("div", { className: S.providerGroup },
				el("button", {
					type: "button",
					className: S.providerToggle,
					"aria-expanded": collapsed ? "false" : "true",
					"aria-label": t("editor.toggleProvider", { provider: provider === "" ? t("editor.providerEmpty") : provider }),
					onClick: onToggle,
				},
					el("span", { className: S.providerCaret, "data-collapsed": collapsed ? "true" : undefined },
						icon(IconChevronDown)),
					el("span", { className: S.providerName }, provider === "" ? t("editor.providerEmpty") : provider),
					el("span", { className: S.providerCount }, t("editor.entryCount", { count })),
				),
				collapsed ? null : el("div", { className: S.providerBody }, children),
			);
		}

		/**
		 * 只读价目卡片：内置条目与已保存的自定义条目共用同一种呈现。
		 *
		 * 自定义条目保存后收敛成这个形态，需要改动时再点「编辑」展开表单，
		 * 因此列表始终是紧凑可读的，而不是一排常开的输入框。
		 * @param props.entry - 归一化后的条目（价格可能是草稿字符串）。
		 * @param props.badge - 右上角的身份标记。
		 * @param props.actions - 右下角的操作按钮。
		 * @param props.t - 本地化函数。
		 */
		function PriceCard({ entry, badge, actions, t }) {			return el("div", { className: S.card },
				el("div", { className: S.entryHead },
					el("span", { className: S.entryName }, entry.provider + " / " + entry.model),
					el("span", { className: S.entryScope }, badge),
				),
				el(PriceTable, { entry, t }),
				el("div", { className: S.cardFoot },
					el("span", { className: S.note }, entry.note ?? ""),
					el("span", { className: S.cardActions }, actions),
				),
			);
		}

		/** 价格输入：草稿保持字符串，非法输入就地标红提示。 */
		function NumberInput({ value, onChange, label, invalidHint }) {
			const text = String(value ?? "");
			const invalid = priceNumber(text) === null && text.trim() !== "";
			return el("label", { className: S.field },
				el("span", { className: S.fieldLabel }, label),
				el("input", {
					className: S.input,
					type: "text",
					inputMode: "decimal",
					value: text,
					"aria-invalid": invalid ? "true" : undefined,
					title: invalid ? invalidHint : undefined,
					onChange: (event) => onChange(event.target.value),
				}),
			);
		}

		/** 四个价格桶的输入组。 */
		function PriceGrid({ prices, onChange, t }) {
			return el("div", { className: S.grid4 },
				BUCKETS.map((bucket) => el(NumberInput, {
					key: bucket,
					label: t("bucket." + bucket),
					value: prices[bucket] ?? "",
					onChange: (raw) => onChange(bucket, raw),
					invalidHint: t("editor.invalidPriceHint"),
				})),
			);
		}

		/**
		 * 找出 host 必然拒绝、但界面允许构造的状态。
		 *
		 * 这些状态都点得出来：删光条目、新增条目直接保存、勾了「区分峰谷」又把
		 * 规则选回「不区分」、删掉一条仍被引用的规则、把高峰时段填成倒序或没填全。
		 * 不先拦下的话，用户只能看到 host 抛出的技术报错。
		 * @param entries - 当前条目草稿。
		 * @param schedules - 当前规则草稿（只有用户层，内置规则不在此列）。
		 * @param scheduleNames - 当前可用的规则名，用于查悬空引用。
		 * @param t - 本地化函数。
		 * @returns 问题描述列表，全部合法时为空数组。
		 */
		/**
		 * 本地校验搜索单价草稿：提供方 id 非空、单价是非负数字、币种是三个字母。
		 * @param searchPrices - 草稿里的 { 提供方: { amount, currency } }。
		 * @param t - 本地化函数。
		 * @returns 问题列表。
		 */
		function searchPriceProblems(searchPrices, t) {
			const problems = [];
			for (const [provider, price] of Object.entries(searchPrices ?? {})) {
				const id = String(provider ?? "").trim();
				if (id === "") {
					problems.push(t("editor.searchPriceNoProvider"));
					continue;
				}
				const currency = String(price?.currency ?? "").trim();
				if (priceNumber(price?.amount) === null || !/^[A-Za-z]{3}$/.test(currency)) {
					problems.push(t("editor.searchPriceInvalid", { provider: id }));
				}
			}
			return problems;
		}

		function collectProblems(entries, schedules, scheduleNames, t) {
			const problems = [];
			// 条目可以为空：规则区与条目区各自独立，文档把「先建规则、再挂到条目上」
			// 写成了正常顺序，因此只有 `schedules` 的文件必须存得下去（内置层照常生效）。
			for (const entry of entries) {
				const provider = entry.provider.trim() === "" ? "*" : entry.provider.trim();
				const model = entry.model.trim();
				const label = provider + " / " + (model === "" ? t("editor.untitledModel") : model);
				if (model === "") problems.push(t("editor.errorNoModel", { entry: label }));
				if (entry.prices.offPeak === undefined) continue;
				if (entry.schedule === null || entry.schedule === "") {
					problems.push(t("editor.errorNoSchedule", { entry: label }));
				} else if (!scheduleNames.includes(entry.schedule)) {
					problems.push(t("editor.errorUnknownSchedule", { entry: label }));
				}
			}
			for (const [name, schedule] of Object.entries(schedules)) {
				problems.push(...collectWindowProblems(schedule, name, t));
			}
			return problems;
		}

		/**
		 * 高峰星期的一行摘要。
		 *
		 * 用全称（`周一`）而不是星期按钮上的单字（`一`）：单字在按钮那一排里因为
		 * 有「高峰星期」的标签而不会歧义，进了摘要就只剩「一–五」，看不出是什么。
		 * 连续三天以上压成区间（`周一 至 周五`），否则逐天列出。
		 */
		function scheduleDaysText(peakDays, t) {
			const days = [...new Set(peakDays)].sort((a, b) => a - b);
			const nameOf = day => t("weekdayLong." + WEEKDAY_KEYS[day]);
			const parts = [];
			for (let index = 0; index < days.length;) {
				let end = index;
				while (end + 1 < days.length && days[end + 1] === days[end] + 1) end += 1;
				if (end - index + 1 >= 3) {
					parts.push(t("editor.dayRange", { from: nameOf(days[index]), to: nameOf(days[end]) }));
				} else {
					for (let at = index; at <= end; at += 1) parts.push(nameOf(days[at]));
				}
				index = end + 1;
			}
			return parts.join(t("editor.listSeparator"));
		}

		/** 一条规则的一行摘要：时区 · 高峰星期 · 高峰时段 · 节假日（有才显示）。 */
		function scheduleSummary(schedule, t, holidaySets) {
			const windows = schedule.peakWindows
				.map(window => padClock(window?.[0]) + "–" + padClock(window?.[1]))
				.join(t("editor.listSeparator"));
			const holiday = schedule.holidays === undefined || schedule.holidays === null
				? null
				: holidaySets?.[schedule.holidays]?.name ?? schedule.holidays;
			return [schedule.timezone, scheduleDaysText(schedule.peakDays, t), windows, holiday]
				.filter(part => part !== null && part !== undefined)
				.join(" · ");
		}

		/**
		 * 拆出 `HH:MM` 的时与分。
		 *
		 * 编辑器把时和分拆成两个输入框，因此草稿里会出现未补零的中间态（`9:5`）
		 * 甚至空的一半（`:05`）。这里照原样拆开，让用户能接着往下敲，而不是在打字
		 * 过程中把值改写成别的东西。
		 */
		function clockParts(clock) {
			const [hour = "", minute = ""] = String(clock ?? "").split(":");
			return { hour, minute };
		}

		/**
		 * 规整一个时/分输入：只留数字，最多两位。
		 *
		 * 两位仍超范围时（`25` 时、`61` 分）只认后一位：用户因此不必先清空再重敲，
		 * 而且 `25:61` 这类值根本落不进草稿。
		 * @param part - `hour` 或 `minute`。
		 * @param raw - 输入框里的原始文本。
		 * @returns 规整后的文本，可能是空串（未填）。
		 */
		function sanitizeClock(part, raw) {
			const max = part === "hour" ? 23 : 59;
			const digits = String(raw).replace(/\D/g, "").slice(0, 2);
			if (digits.length <= 1) return digits;
			return Number(digits) <= max ? digits : digits.slice(1);
		}

		/**
		 * 编辑器的时刻解析：容忍未补零（`9:5`），但范围仍然要合法。
		 *
		 * 与 host 的严格 `HH:MM` 判据分开：host 只接受补零后的值，因此写文件前会
		 * 用 {@link padClock} 补齐，而这里要接受用户正在敲的中间态。
		 * @returns 当日分钟数，非法时为 null。
		 */
		function clockMinutes(clock) {
			const match = /^(\d{1,2}):(\d{1,2})$/.exec(String(clock ?? ""));
			if (match === null) return null;
			const hour = Number(match[1]);
			const minute = Number(match[2]);
			if (hour > 23 || minute > 59) return null;
			return hour * 60 + minute;
		}

		/** 补零成 host 要求的 `HH:MM`；解析不了时原样返回，交给校验报错。 */
		function padClock(clock) {
			const match = /^(\d{1,2}):(\d{1,2})$/.exec(String(clock ?? ""));
			if (match === null) return String(clock ?? "");
			return match[1].padStart(2, "0") + ":" + match[2].padStart(2, "0");
		}

		/** 补零一条规则的全部窗口，写文件前调用。 */
		function padWindows(schedule) {
			return {
				...schedule,
				peakWindows: (schedule.peakWindows ?? []).map(window => [padClock(window?.[0]), padClock(window?.[1])]),
			};
		}

		/**
		 * 一条规则的高峰时段问题。
		 *
		 * 时和分分开输入后，单个数位已经不可能超范围；剩下的两类错误是没填全与
		 * 结束不晚于开始（`12:05–09:07`），都在这里拦下。
		 * @param schedule - 规则草稿。
		 * @param name - 规则名，用于定位提示。
		 * @param t - 本地化函数。
		 * @returns 问题描述列表。
		 */
		function collectWindowProblems(schedule, name, t) {
			const windows = schedule.peakWindows;
			if (!Array.isArray(windows) || windows.length === 0) return [t("editor.errorNoWindow", { rule: name })];
			const problems = [];
			for (const [index, window] of windows.entries()) {
				const start = clockMinutes(window?.[0]);
				const end = clockMinutes(window?.[1]);
				const position = index + 1;
				if (start === null || end === null) {
					problems.push(t("editor.errorWindowFormat", { rule: name, index: position }));
				} else if (start >= end) {
					problems.push(t("editor.errorWindowOrder", { rule: name, index: position }));
				}
			}
			return problems;
		}

		/**
		 * 切换一条条目的峰谷形态（勾选 / 取消勾选「区分峰谷」）。
		 *
		 * 勾上时若条目还没有空闲价，就以高峰价为初值——用户多半只想改其中一档；
		 * 取消时把空闲价与规则引用一起清掉，留着引用会在文件里留下一条用不到的
		 * 关联。
		 * @param entry - 当前条目草稿。
		 * @param enabled - 勾选后的状态。
		 * @param scheduleNames - 可用的规则名，用于给新开启的峰谷挑一个默认规则。
		 * @returns 新的条目草稿。
		 */
		function applySplitToggle(entry, enabled, scheduleNames) {
			const prices = { ...entry.prices };
			if (!enabled) {
				delete prices.offPeak;
				return { ...entry, schedule: null, prices };
			}
			if (prices.offPeak === undefined) prices.offPeak = { ...prices.peak };
			const current = entry.schedule === null || entry.schedule === undefined || entry.schedule === ""
				? null
				: entry.schedule;
			return { ...entry, schedule: current ?? scheduleNames[0] ?? null, prices };
		}

		/**
		 * 选择条目引用的峰谷规则（下拉框）。
		 *
		 * 选一个具体规则即视为开启峰谷，因此不需要用户先回头去找那个勾选框——
		 * 规则下拉曾经在未勾选时被禁用，界面看上去就是「峰谷规则配不了」。
		 * 选回「统一单价」则与取消勾选等价。
		 * @param entry - 当前条目草稿。
		 * @param name - 规则名，空串表示统一单价。
		 * @returns 新的条目草稿。
		 */
		function applyScheduleChoice(entry, name) {
			if (name === "") return applySplitToggle(entry, false, []);
			const prices = entry.prices.offPeak === undefined
				? { ...entry.prices, offPeak: { ...entry.prices.peak } }
				: entry.prices;
			return { ...entry, schedule: name, prices };
		}

		/**
		 * 把编辑草稿拼成一次保存请求的载荷。
		 *
		 * **草稿里的规则一条都不丢**：`schedules` 是用户在界面上显式增删的，未被
		 * 任何条目引用不等于该删。「先建规则、再挂到条目上」是最自然的操作顺序，
		 * 按引用关系过滤会让刚建好的规则在保存时凭空消失；手工写进文件的规则也会
		 * 被一次无关的保存悄悄抹掉。删除只由规则卡片上的 ✕ 触发。
		 *
		 * 时段在写文件前补零：编辑器里时和分是两个输入框，`9:5` 是合法输入，但
		 * host 只认 `HH:MM`。
		 * @param entries - 编辑草稿里的条目。
		 * @param schedules - 编辑草稿里的命名规则表。
		 * @param t - 本地化函数。
		 * @returns `{ entries, schedules, corrected }`；`schedules` 为空时为 null，
		 *   `corrected` 是被归零的非法输入描述。
		 */
		/**
		 * 组装保存用的请求体。
		 *
		 * 汇率也写在用户文件里，因此这里必须把**文件层**那份原样带回去：设置页的保存是
		 * 整份覆盖写，不带就等于「保存一次价目表就把汇率清空」。带的是 `file.exchangeRates`
		 * 而不是生效值——后者可能被 `cordis.yml` 覆盖，写回去会把管理员配置固化进用户文件。
		 * @param entries - 编辑草稿里的条目。
		 * @param schedules - 编辑草稿里的规则。
		 * @param t - 本地化函数。
		 * @param rates - 文件层汇率（来自快照），省略时请求体里不带该字段。
		 * @param searchPrices - 编辑草稿里的按提供方搜索单价表（文件层口径，不含内置价）。
		 * @param fileSearchPrices - 快照里文件层原有的搜索单价表。文件层原本配过、现在草稿里
		 *   一个都不剩（全部删除 / 恢复内置）时必须显式传空表：host 把「缺这个键」当作旧版
		 *   客户端而保留旧值，光省略键会让删除看起来没生效。
		 * @returns 请求体，`corrected` 是被改写过的价格字段（用于提示）。
		 */
		function buildSavePayload(entries, schedules, t, rates, searchPrices, fileSearchPrices = {}) {
			const corrected = [];
			const payload = entries.map((entry) => {
				const provider = entry.provider.trim() === "" ? "*" : entry.provider.trim();
				const model = entry.model.trim();
				const label = provider + " / " + (model === "" ? t("editor.untitledModel") : model);
				const split = entry.prices.offPeak !== undefined;
				// 平面条目（没有空闲价）用不到峰谷判定，但**文件里已有的 `schedule` 引用不能丢**：
				// host 的校验允许这种写法，保存一次就被「规整」掉属于静默改写用户文件。
				const schedule = split ? entry.schedule : (entry.schedule ?? null);
				const peak = toPriceBlock(entry.prices.peak);
				const offPeak = split ? toPriceBlock(entry.prices.offPeak) : null;
				for (const bucket of [...peak.corrected, ...(offPeak?.corrected ?? [])]) {
					corrected.push(label + " · " + t("bucket." + bucket));
				}
				return {
					id: entry.id,
					provider,
					model,
					currency: entry.currency.trim() === "" ? DEFAULT_CURRENCY : entry.currency.trim().toUpperCase(),
					...(schedule === null || schedule === "" ? {} : { schedule }),
					prices: {
						peak: peak.prices,
						...(offPeak === null ? {} : { offPeak: offPeak.prices }),
					},
					...(entry.note === undefined ? {} : { note: entry.note }),
					...(entry.source === undefined ? {} : { source: entry.source }),
				};
			});
			const savedSearchPrices = {};
			for (const [provider, price] of Object.entries(searchPrices ?? {})) {
				const amount = priceNumber(price?.amount);
				const currency = String(price?.currency ?? "").trim().toUpperCase();
				if (amount !== null && /^[A-Z]{3}$/.test(currency)) savedSearchPrices[provider] = { amount, currency };
			}
			const rateList = Object.entries(rates ?? {});
			const hasSavedSearchPrices = Object.keys(savedSearchPrices).length > 0;
			const clearingSearchPrices = !hasSavedSearchPrices && Object.keys(fileSearchPrices ?? {}).length > 0;
			return {
				entries: payload,
				...(rateList.length === 0 ? {} : { exchangeRates: Object.fromEntries(rateList) }),
				...(hasSavedSearchPrices || clearingSearchPrices ? { searchPrices: savedSearchPrices } : {}),
				schedules: Object.keys(schedules).length === 0
					? null
					: Object.fromEntries(Object.entries(schedules).map(([name, schedule]) => [name, padWindows(schedule)])),
				corrected,
			};
		}

		/**
		 * 把一次价格输入落到草稿上。
		 *
		 * 原样保留字符串，不做数字转换：输入「1.」时 `Number("1.")` 得到 1，
		 * 小数点会被吞掉，用户因此根本敲不出小数。转换与校验在保存时进行。
		 * @param prices - 当前价格草稿。
		 * @param tariff - `peak` 或 `offPeak`。
		 * @param bucket - 计费桶名。
		 * @param raw - 输入框的原始文本。
		 * @returns 新的价格草稿。
		 */
		function applyPriceDraft(prices, tariff, bucket, raw) {
			return { ...prices, [tariff]: { ...prices[tariff], [bucket]: raw } };
		}

		/**
		 * 把编辑器里的价格草稿转成数字，无法解析的输入就地归零。
		 *
		 * 价格表是人工维护的，一个笔误不该阻塞整次保存、连带其它条目一起丢掉。
		 * 因此非法值按 0 写入，并把被归零的桶报回给调用方提示用户；保存成功后
		 * 草稿会从文件重新装载，输入框随即显示被修正后的 0。
		 * @param block - 四个桶的草稿值（字符串或数字）。
		 * @returns `{ prices, corrected }`，`corrected` 是被归零的桶名。
		 */
		function toPriceBlock(block) {
			const prices = {};
			const corrected = [];
			for (const bucket of BUCKETS) {
				const text = String(block[bucket] ?? "").trim();
				if (text === "") {
					prices[bucket] = 0;
					continue;
				}
				const value = Number(text);
				if (!Number.isFinite(value) || value < 0) {
					prices[bucket] = 0;
					corrected.push(bucket);
					continue;
				}
				prices[bucket] = value;
			}
			return { prices, corrected };
		}

		/**
		 * provider / model 选择框：官方 Menu 皮肤的下拉列表 + 自由输入。
		 *
		 * adapter 允许接受未列出的模型 id，所以输入必须保持自由；下拉只是把当前
		 * dsh 配置里已有的路由与模型变成可点选项。列表用 ui-primitives 的 Menu
		 * （与其它下拉同一套皮肤、定位与外部点击行为），触发器是一个带箭头的输入
		 * 框，点箭头开列表、直接输入则按原文生效。
		 * @param props.label - 字段名。
		 * @param props.value - 当前值。
		 * @param props.onChange - 值变更回调。
		 * @param props.options - 建议选项。
		 * @param props.placeholder - 输入占位文本。
		 * @param props.emptyHint - 没有建议时列表里显示的说明。
		 * @param props.onOverlayToggle - 展开/收起列表时通知外层，让外层面板在这期间
		 *   让出外部点击处理：Menu 的列表经 portal 渲染到 body，外层面板的关闭判定
		 *   会把它当成「面板之外」，从而在选中候选的那一次点击上先关掉整个面板。
		 * @param props.t - 本地化函数。
		 */
		function RouteField({ label, value, onChange, options, placeholder, emptyHint, onOverlayToggle, t }) {
			const [open, setOpen] = useState(false);
			// 用 effect 而不是在事件里配对增减：Menu 自己也会因外部点击或 Escape
			// 关闭，只有跟随 open 状态才能保证计数不会漏减。
			useEffect(() => {
				if (!open) return;
				onOverlayToggle?.(true);
				return () => onOverlayToggle?.(false);
			}, [open, onOverlayToggle]);
			const items = options.length === 0
				? [{ type: "label", id: "empty", text: emptyHint }]
				: options.map(option => ({ id: option, label: option }));
			return el("div", { className: S.field },
				el("span", { className: S.fieldLabel }, label),
				el(Menu, {
					open,
					items,
					selectedId: options.includes(value) ? value : undefined,
					onSelect: (id) => {
						onChange(id);
						setOpen(false);
					},
					onClose: () => setOpen(false),
					align: "start",
					portal: true,
					compact: true,
					className: S.menuList,
					anchor: el("span", { className: S.combo },
						el("input", {
							className: S.comboInput,
							type: "text",
							value,
							placeholder,
							onChange: (event) => onChange(event.target.value),
						}),
						el("button", {
							type: "button",
							className: S.comboToggle,
							"aria-haspopup": "listbox",
							"aria-expanded": open,
							"aria-label": t("editor.toggleOptions", { label }),
							onClick: () => setOpen(!open),
						}, icon(IconChevronDown)),
					),
				}),
			);
		}

		/**
		 * 只读下拉选择器：与 provider / model 的组合框同一套外观（`.tf_combo` +
		 * 官方 `Menu`），但不接受自由输入——值必须取自候选。
		 *
		 * 原生 `<select>` 的弹出列表由系统绘制：浅色高亮、字体与圆角都不跟随主题，
		 * 和旁边的组合框摆在一起很跳。改用同一套 Menu 之后，条目表单里四个选择控件
		 * 长得一样、展开方式也一样。
		 * @param props.label - 字段标签。
		 * @param props.value - 当前值（与某个 `option.id` 相等）。
		 * @param props.options - `[{ id, label }]`。
		 * @param props.onChange - 选中回调，参数是 `option.id`。
		 * @param props.onOverlayToggle - 展开状态变化时调用，供外层吸顶。
		 * @param props.t - 本地化函数。
		 */
		function SelectField({ label, value, options, onChange, onOverlayToggle, t }) {
			const [open, setOpen] = useState(false);
			// 与 RouteField 同理：跟随 open 状态配对增减，Menu 自己关掉时也计数正确。
			useEffect(() => {
				if (!open) return;
				onOverlayToggle?.(true);
				return () => onOverlayToggle?.(false);
			}, [open, onOverlayToggle]);
			const current = options.find(option => option.id === value);
			return el("div", { className: S.field },
				el("span", { className: S.fieldLabel }, label),
				el(Menu, {
					open,
					items: options.map(option => ({ id: option.id, label: option.label })),
					selectedId: value,
					onSelect: (id) => {
						onChange(id);
						setOpen(false);
					},
					onClose: () => setOpen(false),
					align: "start",
					portal: true,
					compact: true,
					className: S.menuList,
					anchor: el("span", { className: S.combo },
						// 取值区本身也是按钮：只读字段没有输入框，只留右侧箭头可点会别扭，
						// 整块都能展开才符合对下拉框的预期。两处都 toggle，互不冲突。
						el("button", {
							type: "button",
							className: S.comboValue,
							"aria-haspopup": "listbox",
							"aria-expanded": open,
							"aria-label": t("editor.toggleOptions", { label }),
							onClick: () => setOpen(!open),
						}, current === undefined ? value : current.label),
						el("button", {
							type: "button",
							className: S.comboToggle,
							// 箭头只是取值区那个按钮的视觉重复：再给它一个同样的
							// `aria-label` 会让屏幕阅读器读出两个同名控件，也白白多一个
							// Tab 停靠点。保留点击（点箭头同样能展开），但从可访问性树与
							// 键盘顺序里移出去。
							"aria-hidden": "true",
							tabIndex: -1,
							onClick: () => setOpen(!open),
						}, icon(IconChevronDown)),
					),
				}),
			);
		}

		/** 单条价目的编辑卡片。 */
		function EntryEditor({ entry, index, scheduleNames, routes, onOverlayToggle, onChange, onRemove, onCollapse, t }) {
			const split = entry.prices.offPeak !== undefined;
			const update = (patch) => onChange(index, { ...entry, ...patch });
			const updatePrices = (tariff, bucket, raw) => {
				onChange(index, { ...entry, prices: applyPriceDraft(entry.prices, tariff, bucket, raw) });
			};
			const toggleSplit = (enabled) => onChange(index, applySplitToggle(entry, enabled, scheduleNames));
			// provider 一旦匹配上已配置的路由，模型建议就收窄到该路由的模型；
			// 未匹配时退回全部模型，保持「先填模型再填 provider」也能用。
			const matched = routes.find(route => route.id === entry.provider);
			const providerOptions = routes.map(route => route.id);
			const modelOptions = matched === undefined
				? [...new Set(routes.flatMap(route => route.models.map(model => model.id)))]
				: matched.models.map(model => model.id);
			return el("div", { className: S.card },
				el("div", { className: S.entryHead },
					el("span", { className: S.entryName }, entry.model === "" ? t("editor.newEntry") : entry.model),
					el("span", { className: S.panelActions },
						el(Button, {
							variant: "ghost",
							size: "sm",
							onClick: () => onCollapse(index),
						}, t("editor.collapse")),
						el("button", { type: "button", className: S.iconButton, title: t("editor.remove"), onClick: () => onRemove(index) }, "✕"),
					),
				),
				el("div", { className: S.grid2 },
					el(RouteField, {
						label: t("editor.provider"),
						value: entry.provider,
						onChange: (next) => update({ provider: next }),
						options: providerOptions,
						placeholder: "deepseek-official",
						emptyHint: t("editor.noProviderOptions"),
						onOverlayToggle,
						t,
					}),
					el(RouteField, {
						label: t("editor.model"),
						value: entry.model,
						onChange: (next) => update({ model: next }),
						options: modelOptions,
						placeholder: "deepseek-flash",
						emptyHint: t("editor.noModelOptions"),
						onOverlayToggle,
						t,
					}),
				),
				el("div", { className: S.grid2, style: { marginTop: "6px" } },
					el(SelectField, {
						label: t("editor.currency"),
						value: entry.currency,
						options: currencyOptions(entry.currency).map(code => ({ id: code, label: currencyLabel(code) })),
						onChange: (code) => update({ currency: code }),
						onOverlayToggle,
						t,
					}),
					// 不随 `split` 禁用：选一个规则本身就等于开启峰谷，禁用会让
					// 界面看上去「峰谷规则配不了」。选回「统一单价」等价于取消勾选。
					el(SelectField, {
						label: t("editor.schedule"),
						value: entry.schedule ?? "",
						options: [
							{ id: "", label: t("editor.scheduleNone") },
							...scheduleNames.map(name => ({ id: name, label: name })),
						],
						onChange: (name) => onChange(index, applyScheduleChoice(entry, name)),
						onOverlayToggle,
						t,
					}),
				),
				el("label", { className: S.checkRow, style: { marginTop: "8px" } },
					el("input", {
						type: "checkbox",
						checked: split,
						onChange: (event) => toggleSplit(event.target.checked),
					}),
					t("editor.splitTariff"),
				),
				el("div", { className: S.section },
					el("div", { className: S.sectionTitle }, split ? t("editor.peakPrices") : t("editor.prices")),
					el("div", { style: { marginTop: "5px" } },
						el(PriceGrid, {
							prices: entry.prices.peak,
							onChange: (bucket, raw) => updatePrices("peak", bucket, raw),
							t,
						}),
					),
				),
				split
					? el("div", { className: S.section },
						el("div", { className: S.sectionTitle }, t("editor.offPeakPrices")),
						el("div", { style: { marginTop: "5px" } },
							el(PriceGrid, {
								prices: entry.prices.offPeak,
								onChange: (bucket, raw) => updatePrices("offPeak", bucket, raw),
								t,
							}),
						),
					)
					: null,
			);
		}

		/**
		 * 命名调度规则的编辑卡片。
		 *
		 * 与条目表单同构：顶部有「完成」键收起，自定义规则的名字就地可改。改名
		 * 在失焦或回车时提交，而不是每敲一个字就改一次键——中间态（空名字、与
		 * 现有规则重名）会让规则表在打字过程中处于非法状态。
		 */
		function ScheduleEditor({ name, schedule, scheduleNames, holidaySets, onChange, onRename, onRemove, onRevert, onCollapse, builtin, overridden, t }) {
			const [draftName, setDraftName] = useState(name);
			const trimmed = draftName.trim();
			const nameProblem = trimmed === ""
				? t("editor.errorRuleNameEmpty")
				: trimmed !== name && scheduleNames.includes(trimmed)
					? t("editor.errorRuleNameTaken")
					: null;
			const commitName = () => {
				// 非法名字就地退回原名：保存用的是已提交的名字，输入框不能停在一个
				// 文件里并不存在的名字上。
				if (nameProblem !== null) {
					setDraftName(name);
					return;
				}
				if (trimmed !== name) onRename(trimmed);
			};
			const toggleDay = (day) => {
				const days = schedule.peakDays.includes(day)
					? schedule.peakDays.filter((value) => value !== day)
					: [...schedule.peakDays, day].sort((a, b) => a - b);
				onChange({ ...schedule, peakDays: days });
			};
			const setClock = (index, side, part, raw) => {
				const windows = schedule.peakWindows.map((window, position) => {
					if (position !== index) return window;
					const next = { ...clockParts(window?.[side]), [part]: sanitizeClock(part, raw) };
					const clock = next.hour + ":" + next.minute;
					return side === 0 ? [clock, window?.[1] ?? ""] : [window?.[0] ?? "", clock];
				});
				onChange({ ...schedule, peakWindows: windows });
			};
			/** 失焦补零：`9` 变 `09`，免得用户还得自己补齐两位。 */
			const padField = (index, side, part) => {
				const clock = clockParts(schedule.peakWindows[index]?.[side]);
				const value = part === "hour" ? clock.hour : clock.minute;
				if (value === "" || value.length === 2) return;
				setClock(index, side, part, "0" + value);
			};
			return el("div", { className: S.card },
				el("div", { className: S.entryHead },
					builtin
						? el("span", { className: S.entryName }, name)
						: el("input", {
							className: S.ruleName,
							value: draftName,
							"aria-invalid": nameProblem === null ? undefined : "true",
							"aria-label": t("editor.scheduleName"),
							placeholder: t("editor.scheduleName"),
							onChange: (event) => setDraftName(event.target.value),
							onBlur: commitName,
							onKeyDown: (event) => {
								if (event.key !== "Enter") return;
								event.preventDefault();
								event.currentTarget.blur();
							},
						}),
					el("span", { className: S.panelActions },
						builtin ? el("span", { className: S.entryScope }, t("editor.builtinSchedule")) : null,
						// 覆盖过内置规则才给「恢复内置」：没改过就没有可恢复的东西。
						builtin && overridden
							? el(Button, { variant: "ghost", size: "sm", onClick: onRevert }, t("editor.revertSchedule"))
							: null,
						el(Button, { variant: "ghost", size: "sm", onClick: onCollapse }, t("editor.collapse")),
						builtin ? null : el("button", { type: "button", className: S.iconButton, title: t("editor.remove"), onClick: onRemove }, "✕"),
					),
				),
				nameProblem === null ? null : el("p", { className: S.error }, nameProblem),
				// 时区与法定节假日并排一行；高峰星期独占一行——7 个星期按钮本身要
				// 214px，挤在两列网格的一列里会把面板宽度下限顶到 460px 以上，
				// 独占一行后下限回到单价表那边（约 380px）。
				el("div", { className: S.grid2 },
					el("label", { className: S.field },
						el("span", { className: S.fieldLabel }, t("editor.timezone")),
						el(TimezoneSelect, {
							value: schedule.timezone,
							onChange: (zone) => onChange({ ...schedule, timezone: zone }),
						}),
					),
					el("label", { className: S.field },
						el("span", { className: S.fieldLabel }, t("editor.holidays")),
						el(HolidaySelect, {
							value: schedule.holidays,
							holidaySets,
							t,
							onChange: (holidays) => onChange({ ...schedule, holidays }),
						}),
					),
				),
				el("span", { className: S.sectionHint, style: { margin: "4px 0 0" } }, t("editor.holidaysHint")),
				el("div", { className: S.field, style: { marginTop: "6px" } },
					el("span", { className: S.fieldLabel }, t("editor.peakDays")),
					el("div", { className: S.days },
						WEEKDAY_KEYS.map((key, day) => el("button", {
							key,
							type: "button",
							className: S.day,
							"data-active": schedule.peakDays.includes(day) ? "true" : undefined,
							onClick: () => toggleDay(day),
						}, t("weekday." + key))),
					),
				),
				el("div", { className: S.section },
					el("div", { className: S.sectionTitle }, t("editor.peakWindows")),
					el("div", { className: S.windows, style: { marginTop: "5px" } },
						schedule.peakWindows.map((window, index) => {
							const start = clockMinutes(window?.[0]);
							const end = clockMinutes(window?.[1]);
							const invalid = start === null || end === null || start >= end;
							// 时和分各占一个窄输入框：整条 `HH:MM` 用一个框收，框宽会远大于
							// 内容，而且 25:61 这类值只有到保存时才会被拒绝。
							const clock = (side, part) => el("input", {
								className: S.clock,
								type: "text",
								inputMode: "numeric",
								maxLength: 2,
								value: clockParts(window?.[side])[part],
								"aria-invalid": invalid ? "true" : undefined,
								"aria-label": t(part === "hour" ? "editor.hour" : "editor.minute"),
								onChange: (event) => setClock(index, side, part, event.target.value),
								onBlur: () => padField(index, side, part),
							});
							return el("div", { key: index, className: S.window },
								clock(0, "hour"),
								el("span", { className: S.clockSep }, ":"),
								clock(0, "minute"),
								el("span", { className: S.windowDash }, "–"),
								clock(1, "hour"),
								el("span", { className: S.clockSep }, ":"),
								clock(1, "minute"),
								invalid ? el("span", { className: S.windowHint }, t("editor.windowInvalid")) : null,
								el("button", {
									type: "button",
									className: S.iconButton,
									style: { marginLeft: "auto" },
									title: t("editor.remove"),
									onClick: () => onChange({
										...schedule,
										peakWindows: schedule.peakWindows.filter((_, position) => position !== index),
									}),
								}, "✕"),
							);
						}),
					),
					el(Button, {
						variant: "outline",
						size: "sm",
						style: { marginTop: "6px" },
						onClick: () => onChange({ ...schedule, peakWindows: [...schedule.peakWindows, ["09:00", "12:00"]] }),
					}, t("editor.addWindow")),
				),
			);
		}

		/**
		 * 收敛态的规则卡片：名字 + 一行摘要 + 操作位，与条目卡片同构。
		 *
		 * 规则默认收起：一条规则占满时区、星期、时段三块控件，展开着会把它下面的
		 * 内容挤到很远；需要改时点「编辑」。
		 */
		function RuleCard({ name, schedule, badge, holidaySets, t, actions }) {
			return el("div", { className: S.card },
				el("div", { className: S.entryHead },
					el("span", { className: S.entryName }, name),
					el("span", { className: S.entryScope }, badge),
				),
				el("p", { className: S.ruleSummary }, scheduleSummary(schedule, t, holidaySets)),
				el("div", { className: S.cardFoot },
					el("span", { className: S.note }, ""),
					el("span", { className: S.cardActions }, actions),
				),
			);
		}

		/**
		 * 未保存草稿的跨挂载暂存。
		 *
		 * 键是 `pricing` 句柄（模块单例），因此切标签 / 关面板卸载编辑器后，重新挂载
		 * 仍能拿回草稿；测试里每个用例各自建句柄，互不串味。保存 / 重置 / 放弃修改时
		 * 清空。
		 */
		const draftStash = new WeakMap();

		/**
		 * 记住 / 清空一次编辑会话的草稿。
		 *
		 * 编辑器在切标签或关面板时会卸载，组件内 state 随之消失；草稿存在这里就能
		 * 在重新挂载后恢复。保存、重置、放弃修改都会把它清空。
		 * @param pricing - 价目表句柄（暂存的键）。
		 * @param draft - `{ entries, schedules }`，或 null 表示清空。
		 */
		function rememberDraft(pricing, draft) {
			if (draft === null || draft === undefined) draftStash.delete(pricing);
			else draftStash.set(pricing, draft);
		}

		/**
		 * 价格与峰谷规则编辑器。
		 *
		 * 编辑草稿只在保存时写回 host，因此内置条目始终只读展示，
		 * 用户文件承载全部改动。
		 */
		function PricingEditor({ pricing, t, onOverlayToggle }) {
			const store = usePricingState(pricing);
			const data = store.data;
			const [busy, setBusy] = useState(false);
			const [message, setMessage] = useState(null);
			/** 上一条提示是否为「非法输入已归零」的警示。 */
			const [corrected, setCorrected] = useState(false);
			const [failure, setFailure] = useState(null);
			// 草稿为 null 表示尚未编辑，直接展示从文件装载的内容。
			//
			// 用派生值而不是在 effect 里 setState：effect 在服务端渲染下不执行，
			// 首帧会渲染成空编辑器；渲染期 setState 在服务端渲染下同样不会重渲染。
			//
			// 草稿按 pricing 句柄暂存：切到「明细」标签或关闭面板都会卸载编辑器，
			// 组件内 state 随之消失——用户刚改的内容会无声丢失。暂存后重新挂载即可恢复，
			// 并在保存 / 重置 / 放弃修改时清掉（见 markClean / setDraft）。
			const [draft, setDraftState] = useState(() => draftStash.get(pricing) ?? null);
			const setDraft = (next) => {
				rememberDraft(pricing, next);
				setDraftState(next);
			};
			/** 草稿已经落盘（保存 / 重置成功）：清掉暂存，只刷新显示。 */
			const markClean = (next) => {
				rememberDraft(pricing, null);
				setDraftState(next);
			};
			// 路由建议单独取：编辑器挂载后发一次，拿到再合并进快照；价目表不等模型发现。
			useEffect(() => {
				void pricing.loadRoutes?.();
			}, [pricing]);
			const loaded = useMemo(
				() => (data === null ? null : adoptFileLayer(data.file)),
				[data],
			);
			const entries = draft === null ? (loaded?.entries ?? []) : draft.entries;
			const schedules = draft === null ? (loaded?.schedules ?? {}) : draft.schedules;
			const searchPrices = draft === null ? (loaded?.searchPrices ?? {}) : (draft.searchPrices ?? {});
			// 内置搜索单价：只对应 DeepSeek 官方 Search API（由 host 快照提供，只读）。
			const builtinSearchPrices = data?.builtinSearchPrices ?? {};
			/** 草稿与文件层是否真的不同（只有不同才提示「有未保存的修改」）。 */
			const dirty = draft !== null && loaded !== null
				&& JSON.stringify(draft) !== JSON.stringify(loaded);
			// 正在展开编辑的条目 id。其余条目收敛成只读价目卡片，与内置条目同一形态。
			const [editingIds, setEditingIds] = useState(() => new Set());
			// 正在展开编辑的规则名。规则同样默认收敛成只读卡片。
			const [editingSchedules, setEditingSchedules] = useState(() => new Set());
			// 被**展开**的供应商分组。默认全部折叠：条目多起来之后，先给一张
			// 「供应商 · 条数」的清单，要看细节再展开，比一屏铺开的卡片更好扫。
			const [expandedProviders, setExpandedProviders] = useState(() => new Set());
			// 搜索单价编辑：新增行的输入框。
			const [newSearchProvider, setNewSearchProvider] = useState("");
			const [newSearchAmount, setNewSearchAmount] = useState("");
			const [newSearchCurrency, setNewSearchCurrency] = useState("CNY");
			const toggleProvider = (provider) => setExpandedProviders((previous) => {
				const next = new Set(previous);
				if (next.has(provider)) next.delete(provider);
				else next.add(provider);
				return next;
			});
			// 单桶更新各自只改一个字段，避免两次 setDraft 互相覆盖。
			const setEntries = (next) => setDraft({ entries: next, schedules, searchPrices });
			const setSchedules = (next) => setDraft({ entries, schedules: next, searchPrices });
			const setSearchPrices = (next) => setDraft({ entries, schedules, searchPrices: next });
			const setOneSearchPrice = (provider, patch) => setSearchPrices({
				...searchPrices,
				// 第一次改内置行时草稿里还没有它：没写的字段以内置价为起点，
				// 否则只改金额会把币种清空、保存时被本地校验拦下。
				[provider]: {
					...(builtinSearchPrices[provider] ?? {}),
					...(searchPrices[provider] ?? {}),
					...patch,
				},
			});
			/** 删除某提供方的单价草稿；内置提供方回到内置价。 */
			const removeSearchPrice = (provider) => {
				const next = { ...searchPrices };
				delete next[provider];
				setSearchPrices(next);
			};
			const addSearchPrice = () => {
				const provider = newSearchProvider.trim();
				if (provider === "") {
					setFailure(t("editor.searchPriceNoProvider"));
					return;
				}
				if (searchPrices[provider] !== undefined) {
					setFailure(t("editor.searchPriceDuplicate", { provider }));
					return;
				}
				const currency = newSearchCurrency.trim().toUpperCase();
				if (priceNumber(newSearchAmount) === null || !/^[A-Z]{3}$/.test(currency)) {
					setFailure(t("editor.searchPriceInvalid", { provider }));
					return;
				}
				setSearchPrices({ ...searchPrices, [provider]: { amount: newSearchAmount.trim(), currency } });
				setNewSearchProvider("");
				setNewSearchAmount("");
				setFailure(null);
			};
			/**
			 * 一次改掉条目与规则。
			 *
			 * 改名与删规则都要同时动两边（规则键 + 条目的引用），分两次 `setDraft`
			 * 会让后一次用闭包里的旧值覆盖前一次。
			 */
			const setBoth = (nextEntries, nextSchedules) => setDraft({ entries: nextEntries, schedules: nextSchedules, searchPrices });
			/** 重新装载草稿：丢弃本地编辑并拉取最新文件内容。 */
			const reload = useCallback(async (force) => {
				setDraft(null);
				// 草稿被丢弃，展开态里的名字可能已经不存在，一并清掉。
				setEditingIds(new Set());
				setEditingSchedules(new Set());
				setFailure(null);
				setMessage(null);
				setCorrected(false);
				await pricing.load(force === true);
			}, [pricing]);
			const builtinNames = Object.keys(data?.builtinSchedules ?? {});
			const scheduleNames = [...new Set([...builtinNames, ...Object.keys(data.schedules ?? {}), ...Object.keys(schedules)])];
			/** 当前已配置的路由，供 provider / model 输入做建议；缺失时退化为纯输入。 */
			const routes = data?.routes ?? [];
			// 搜索单价：内置价（只对应官方 Search API）叠加草稿覆盖；列表含内置与所有草稿键。
			const searchPriceRows = [...new Set([...Object.keys(builtinSearchPrices), ...Object.keys(searchPrices)])].map((provider) => {
				const builtinPrice = builtinSearchPrices[provider];
				const inDraft = searchPrices[provider] !== undefined;
				const price = inDraft ? searchPrices[provider] : builtinPrice;
				return {
					provider,
					price: price ?? { amount: "", currency: "CNY" },
					builtin: builtinPrice !== undefined,
					overridden: inDraft && builtinPrice !== undefined,
				};
			});
			/** 展开一条条目的编辑表单。 */
			const startEditing = (id) => setEditingIds(previous => new Set(previous).add(id));
			/** 收起一条条目的编辑表单，回到只读卡片。 */
			const stopEditing = (id) => setEditingIds((previous) => {
				const next = new Set(previous);
				next.delete(id);
				return next;
			});
			/** 展开一条规则的编辑表单。 */
			const startEditingSchedule = (name) => setEditingSchedules(previous => new Set(previous).add(name));
			/** 收起一条规则的编辑表单，回到只读卡片。 */
			const stopEditingSchedule = (name) => setEditingSchedules((previous) => {
				const next = new Set(previous);
				next.delete(name);
				return next;
			});
			/** 给规则改名，并同步所有引用它的条目。 */
			const renameSchedule = (from, to) => {
				if (from === to) return;
				const nextSchedules = {};
				for (const [key, value] of Object.entries(schedules)) nextSchedules[key === from ? to : key] = value;
				const nextEntries = entries.map(entry => (entry.schedule === from ? { ...entry, schedule: to } : entry));
				setBoth(nextEntries, nextSchedules);
				// 展开态跟着改名，否则卡片会因为键变了而立刻收起。
				setEditingSchedules((previous) => {
					const next = new Set(previous);
					if (next.delete(from)) next.add(to);
					return next;
				});
			};
			/**
			 * 删掉一条规则。
			 *
			 * 引用它的条目会指向一个不存在的规则，host 必然拒绝；这里只清掉引用，
			 * 保留用户填好的空闲价——连带删掉价格比让用户重选一条规则更伤人。
			 * 清掉引用后 {@link collectProblems} 会提示重新选规则。
			 */
			const removeSchedule = (name) => {
				const nextSchedules = { ...schedules };
				delete nextSchedules[name];
				const nextEntries = entries.map(entry => (entry.schedule === name ? { ...entry, schedule: null } : entry));
				setBoth(nextEntries, nextSchedules);
				stopEditingSchedule(name);
			};
			/**
			 * 丢弃对内置规则的覆盖，回到出厂规则。
			 *
			 * 只删规则、不动条目：条目按名字引用，`deepseek` 这个名字随后解析回内置
			 * 规则，正是用户按下「恢复内置」时想要的结果。
			 */
			const revertSchedule = (name) => {
				const nextSchedules = { ...schedules };
				delete nextSchedules[name];
				setBoth(entries, nextSchedules);
			};
			const save = async () => {
				setBusy(true);
				setFailure(null);
				setMessage(null);
				setCorrected(false);
				// 整个保存流程（含本地拦截与载荷组装）都必须在 try 里：
				// `collectProblems` / `buildSavePayload` 会读草稿字段，旧实现把它们放在
				// try 之前，一抛错 `setBusy(false)` 就永远执行不到——按钮卡在「保存中…」，
				// 页面得刷新才能恢复。
				try {
					// 文件读不出来时草稿是空的，保存会覆盖掉用户手写的内容——按钮已禁用，
					// 这里再兜一道（快照可能过期）。
					if (store.data?.file?.error) {
						setFailure(t("editor.fileBrokenHint"));
						return;
					}
					// host 的校验是 fail-loud 的（正确），但界面上这些状态都点得出来，
					// 撞上去只能看到 host 的中文技术报错。在本地先拦下并说清哪里不对。
					const problems = [
						...collectProblems(entries, schedules, scheduleNames, t),
						...searchPriceProblems(searchPrices, t),
					];
					if (problems.length > 0) {
						setFailure(problems.join(t("editor.listSeparator")));
						return;
					}
					// 被归零的非法输入，用于保存后提示用户。
					// 汇率原样带回文件层那份（保存是整份覆盖写，不带就等于清空）。
					// 搜索单价传草稿（文件层口径），同时把文件层原值交给载荷构建器：
					// 草稿里全删光时要显式发空表，host 才会真的清掉旧配置。
					const saved = buildSavePayload(
						entries,
						schedules,
						t,
						store.data?.file?.exchangeRates ?? {},
						searchPrices,
						store.data?.file?.searchPrices ?? {},
					);
					// 别把返回体解构成 `payload`（那是**条目数组**）再取 `payload.exchangeRates`：
					// 数组上没有这个字段，恒为 undefined，请求体就不带汇率了——「修过一次」
					// 的版本正是这么写的，点一次保存照样清空用户文件里的汇率。组件级用例
					// `scripts/test-editor.mjs` 会真正驱动这个按钮，咬住这条接线。
					const body = await pricing.save(saved.entries, saved.schedules, saved.exchangeRates, saved.searchPrices);
					// 已落盘：清掉暂存草稿，只刷新显示。
					markClean(adoptFileLayer(body.file));
					// 保存后全部收敛成只读卡片：列表回到紧凑可读的形态，
					// 与内置条目一致，需要再改时重新点「编辑」。
					setEditingIds(new Set());
					setEditingSchedules(new Set());
					setMessage(saved.corrected.length === 0
						? t("editor.saved")
						: t("editor.savedWithCorrections", { fields: saved.corrected.join(t("editor.listSeparator")) }));
					setCorrected(saved.corrected.length > 0);
				} catch (error) {
					setFailure(String((error && error.message) || error));
				} finally {
					setBusy(false);
				}
			};
			const reset = async () => {
				// 破坏性操作：直接删除用户手写的 token-fee.json，没有撤销。误点即丢数据，
				// 因此先确认；非浏览器环境（测试、SSR）没有 confirm，按已确认处理。
				if (typeof window !== "undefined"
					&& typeof window.confirm === "function"
					&& !window.confirm(t("editor.resetConfirm"))) return;
				setBusy(true);
				setFailure(null);
				setMessage(null);
				setCorrected(false);
				try {
					// 文件本身无效时不要删：用户看到的是空草稿，但磁盘上那份可能是
					// 他手写的、只错了一处的配置。按钮已禁用，这里再兜一道。
					if (store.data?.file?.error) {
						setFailure(t("editor.fileBrokenHint"));
						return;
					}
					const body = await pricing.reset();
					markClean(adoptFileLayer(body.file));
					// 用户层被清空，自定义规则随之消失，展开态也要跟着清掉。
					setEditingIds(new Set());
					setEditingSchedules(new Set());
					setMessage(t("editor.reset"));
				} catch (error) {
					setFailure(String((error && error.message) || error));
				} finally {
					setBusy(false);
				}
			};
			if (data === null) {
				// 首次拉取失败时必须把原因露出来，否则设置页永远停在「正在读取」，
				// 用户无从判断是端点被拒还是网络断了。
				return el("div", null,
					el("p", { className: S.empty }, t("editor.loading")),
					store.error !== null ? el("p", { className: S.error }, store.error) : null,
				);
			}
			// 用户文件读不出来时，草稿是空的；此时「保存」会把整份文件覆盖成空表，
			// 「恢复内置价目」会直接删掉它。两个都禁用，只留「放弃修改并重新载入」
			// 这条非破坏性操作（host 侧还有一道 409 保护）。
			const fileBroken = data.file.error !== null;
			return el("div", null,
				el("div", { className: S.saveBar },
					el(Button, {
						variant: "primary",
						size: "sm",
						disabled: busy || fileBroken,
						onClick: () => { void save(); },
					}, busy ? t("editor.saving") : t("editor.save")),
					el(Button, {
						variant: "outline",
						size: "sm",
						disabled: busy,
						onClick: () => { void reload(true); },
					}, t("editor.discard")),
					el(Button, {
						variant: "outline",
						size: "sm",
						disabled: busy || fileBroken,
						onClick: () => { void reset(); },
					}, t("editor.resetDefaults")),
					el("span", { className: S.saveState },
						fileBroken
							? t("editor.fileBroken")
							: busy
								? t("editor.saving")
								: failure !== null
									? t("editor.saveFailed")
									: message ?? (dirty ? t("editor.unsavedDraft") : t("editor.dirtyHint"))),
				),
				el("p", { className: S.sectionHint }, t("editor.fileHint", { path: data.file.path })),
				store.error !== null || data.file.error !== null
					? el("p", { className: S.error }, store.error ?? data.file.error)
					: null,
				fileBroken ? el("p", { className: S.note }, t("editor.fileBrokenHint")) : null,
				failure !== null ? el("p", { className: S.error }, failure) : null,
				message !== null ? el("p", { className: corrected ? S.warn : S.note }, message) : null,
				el("div", { className: S.section },
					el("div", { className: S.sectionHead },
						el("span", { className: S.sectionTitle }, t("editor.entriesTitle")),
						el(Button, {
							variant: "outline",
							size: "sm",
							onClick: () => {
								const fresh = blankEntry();
								// 新增的条目直接进编辑态：它还没有可展示的价格。
								setEditingIds(previous => new Set(previous).add(fresh.id));
								setEntries(prependEntry(entries, fresh));
							},
						}, t("editor.addEntry")),
					),
					el("p", { className: S.sectionHint }, t("editor.entriesHint")),
					entries.length === 0
						? el("p", { className: S.empty }, t("editor.noEntries"))
						: entryGroupList(entries, editingIds).map(({ key, provider, items, editingId }) => {
							// 该组里只要有条目正在编辑，就强制展开：否则点了「编辑」或
							// 「新增条目」却看不到表单，用户只会以为按钮坏了。折叠的意图
							// 让位于正在进行的编辑。
							return el(ProviderGroup, {
								key,
								provider,
								count: items.length,
								collapsed: !expandedProviders.has(provider) && editingId === undefined,
								onToggle: () => toggleProvider(provider),
								t,
							}, items.map(({ entry, index }) => (editingIds.has(entry.id)
								? el(EntryEditor, {
									key: entry.id + "-" + index,
									entry,
									index,
									scheduleNames,
									routes,
									onOverlayToggle,
									t,
									onChange: (position, next) => setEntries(entries.map((item, at) => (at === position ? next : item))),
									onRemove: (position) => {
										stopEditing(entry.id);
										setEntries(entries.filter((_, at) => at !== position));
									},
									onCollapse: () => stopEditing(entry.id),
								})
								: el(PriceCard, {
									key: entry.id + "-" + index,
									entry,
									badge: entry.prices.offPeak === undefined ? t("editor.customFlat") : t("editor.customSplit"),
									t,
									actions: el(Button, {
										variant: "outline",
										size: "sm",
										onClick: () => startEditing(entry.id),
									}, t("editor.edit")),
								}))));
						}),
				),
				el("div", { className: S.section },
					el("div", { className: S.sectionHead },
						el("span", { className: S.sectionTitle }, t("editor.schedulesTitle")),
						el(Button, {
							variant: "outline",
							size: "sm",
							onClick: () => {
								let index = Object.keys(schedules).length + 1;
								let name = "custom-" + index;
								while (scheduleNames.includes(name)) name = "custom-" + (++index);
								setSchedules({ ...schedules, [name]: blankSchedule() });
								// 新增的规则直接进编辑态：它还没有可展示的摘要。
								startEditingSchedule(name);
							},
						}, t("editor.addSchedule")),
					),
					el("p", { className: S.sectionHint }, t("editor.schedulesHint")),
					scheduleNames.map((name) => {
						const schedule = schedules[name] ?? data.builtinSchedules[name];
						// 内置与否只看名字：名字在内置表里就永远是内置规则，即使它已被
						// 用户覆盖。否则改一次内置规则就会让它变成「自定义」，改名还能
						// 把内置条目引用的名字改走，内置条目会悄悄退回出厂规则。
						const builtin = data.builtinSchedules?.[name] !== undefined;
						const overridden = builtin && schedules[name] !== undefined;
						return editingSchedules.has(name)
							? el(ScheduleEditor, {
								key: name,
								name,
								schedule,
								scheduleNames,
								holidaySets: data.holidaySets,
								builtin,
								overridden,
								t,
								onChange: (next) => setSchedules({ ...schedules, [name]: next }),
								onRename: (to) => renameSchedule(name, to),
								onRemove: () => removeSchedule(name),
								onRevert: () => revertSchedule(name),
								onCollapse: () => stopEditingSchedule(name),
							})
							: el(RuleCard, {
								key: name,
								name,
								schedule,
								holidaySets: data.holidaySets,
								badge: builtin
									? overridden ? t("editor.builtinScheduleOverridden") : t("editor.builtinSchedule")
									: t("editor.customSchedule"),
								t,
								actions: el(Button, {
									variant: "outline",
									size: "sm",
									onClick: () => startEditingSchedule(name),
								}, t("editor.edit")),
							});
					}),
				),
				// 搜索单价：按搜索提供方分别计价。内置价只对应 DeepSeek 官方 Search API，
				// 不套用到其他搜索提供方；其他提供方在这里新增 / 覆盖。
				el("div", { className: S.section, "data-search-prices": "true" },
					el("div", { className: S.sectionHead },
						el("span", { className: S.sectionTitle }, t("editor.searchPricesTitle")),
					),
					el("p", { className: S.sectionHint }, t("editor.searchPricesHint")),
					searchPriceRows.map(({ provider, price, builtin, overridden }) => el("div", { key: provider, className: S.searchPriceRow },
						el("div", { className: S.field },
							el("span", { className: S.fieldLabel }, t("editor.searchPriceProvider")),
							el("span", { className: S.searchPriceName }, provider),
							el("span", { className: S.note }, overridden ? t("editor.searchPriceOverridden") : builtin ? t("editor.searchPriceBuiltin") : ""),
						),
						el(NumberInput, {
							label: t("editor.searchPriceLabel"),
							value: price.amount,
							onChange: (raw) => setOneSearchPrice(provider, { amount: raw }),
							invalidHint: t("editor.searchPriceInvalid", { provider }),
						}),
						el("label", { className: S.field },
							el("span", { className: S.fieldLabel }, t("editor.searchPriceCurrency")),
							el("input", {
								className: S.input,
								type: "text",
								value: String(price.currency ?? ""),
								maxLength: 3,
								onChange: (event) => setOneSearchPrice(provider, { currency: event.target.value.toUpperCase() }),
							}),
						),
						(builtin && !overridden)
							? el("span", null)
							: el(Button, {
								variant: "outline",
								size: "sm",
								onClick: () => removeSearchPrice(provider),
							}, overridden ? t("editor.searchPriceReset") : t("editor.searchPriceRemove")),
					)),
					// 添加其他搜索提供方（不会继承内置官方价）。
					el("div", { className: S.searchPriceRow },
						el("label", { className: S.field },
							el("span", { className: S.fieldLabel }, t("editor.searchPriceNewProvider")),
							el("input", {
								className: S.input,
								type: "text",
								value: newSearchProvider,
								onChange: (event) => setNewSearchProvider(event.target.value),
							}),
						),
						el(NumberInput, {
							label: t("editor.searchPriceLabel"),
							value: newSearchAmount,
							onChange: (raw) => setNewSearchAmount(raw),
							invalidHint: t("editor.searchPriceInvalid", { provider: newSearchProvider || "?" }),
						}),
						el("label", { className: S.field },
							el("span", { className: S.fieldLabel }, t("editor.searchPriceCurrency")),
							el("input", {
								className: S.input,
								type: "text",
								value: newSearchCurrency,
								maxLength: 3,
								onChange: (event) => setNewSearchCurrency(event.target.value.toUpperCase()),
							}),
						),
						el(Button, {
							variant: "outline",
							size: "sm",
							onClick: () => addSearchPrice(),
						}, t("editor.searchPriceAdd")),
					),
				),
				el("div", { className: S.section },
					el("div", { className: S.sectionHead },
						el("span", { className: S.sectionTitle }, t("editor.builtinTitle")),
					),
					el("p", { className: S.sectionHint }, t("editor.builtinHint")),
					// 插件配置层（cordis.yml 的 `pricing` / `schedules`）不在这份草稿里，
					// 但它参与计价。不说明的话，用户会看到一个自己没配过的模型被计价却
					// 找不到来源；顺带让这两个快照字段不再是死数据。
					(data.configEntryCount ?? 0) > 0 || Object.keys(data.configExchangeRates ?? {}).length > 0
						? el("p", { className: S.note, "data-config-layer": "true" }, t("editor.configLayer", {
							entries: data.configEntryCount ?? 0,
							currencies: Object.keys(data.configExchangeRates ?? {}).length,
						}))
						: null,
					// 只读区同样按供应商折叠：内置表现在覆盖两条 DeepSeek 路由，
					// 拉平显示会让「自定义条目」那一段被顶下去。
					entryGroups(data.builtin ?? []).map(({ provider, items }) => el(ProviderGroup, {
						key: provider,
						provider,
						count: items.length,
						collapsed: !expandedProviders.has(BUILTIN_PREFIX + provider),
						onToggle: () => toggleProvider(BUILTIN_PREFIX + provider),
						t,
					}, items.map(({ entry }) => el(PriceCard, {
						key: entry.id,
						entry,
						badge: t("editor.builtinEntry"),
						t,
					})))),
				),
			);
		}

		//#endregion

		//#region 胶囊与面板
		/** 输入框下方的费用胶囊。 */
		function TokenFeePill({ useProjection, t, pricing, sessionId }) {
			const usage = useProjection("tokenFee");
			const auxUsage = useAuxUsage(sessionId);
			const store = usePricingState(pricing);
			const [open, setOpen] = useState(false);
			const [tab, setTab] = useState("detail");
			const anchorRef = useRef(null);
			const panelRef = useRef(null);
			const position = useAnchoredPosition(open, anchorRef, panelRef, tab);
			const close = useCallback(() => setOpen(false), []);
			// 引用必须稳定，否则 useDismiss 的监听器每次渲染都会重装。
			const dismissRoots = useMemo(() => [anchorRef, panelRef], []);
			// 面板内展开的候选列表计数：它们 portal 到 body，需让面板让出外部点击。
			const overlayRef = useRef(0);
			const trackOverlay = useCallback((active) => {
				overlayRef.current += active ? 1 : -1;
			}, []);
			useDismiss(open, close, dismissRoots, overlayRef);
			const entries = store.data?.entries ?? [];
			const currency = store.data?.displayCurrency ?? DEFAULT_CURRENCY;
			// 汇率来自插件配置（快照里的 exchangeRates）；未配置时为空对象，
			// 此时只并列表述各币种，不给折算合计。
			const exchangeRates = store.data?.exchangeRates ?? {};
			const searchPrices = store.data?.searchPrices ?? {};
			const view = useMemo(
				() => computeView(usage, entries, currency, exchangeRates),
				[usage, entries, currency, exchangeRates],
			);
			// 子代理用量：从框架的子代理目录投影取 id，再找 host 要那些会话的用量行。
			const children = useSubagentUsage(useProjection);
			const aux = useMemo(
				() => auxViews(auxUsage, entries, currency, exchangeRates, searchPrices),
				[auxUsage, entries, currency, exchangeRates, searchPrices],
			);
			const subagents = useMemo(
				() => subagentViews(children.children, children.catalog, entries, currency, exchangeRates, children.truncated),
				[children.children, children.catalog, children.truncated, entries, currency, exchangeRates],
			);
			// 合计 = 本会话 + 子代理。**从原始行重算**而不是把两个视图相加：多币种并列、
			// 缺汇率时的折算、未定价计数都要在合并后的行集上重新判定一次，相加会漏掉
			// 「本会话与子代理用了同一种外币」这类跨行情形。
			const combined = useMemo(() => {
				// 合计 = 本会话 + 子代理 + 辅助调用（自动审核等）+ 搜索（按次单价）。
				// 行集仍从原始行重算（多币种 / 缺汇率 / 未定价计数要在合并后重新判定），
				// 搜索金额是展示币种的标量，单独并进总计。
				const rows = [...(usage?.rows ?? []), ...subagents.rows, ...aux.rows];
				const base = subagents.rows.length === 0 && aux.rows.length === 0
					? view
					: computeView({ rows }, entries, currency, exchangeRates);
				return addCurrencyCost(base, aux.searches.byCurrency, exchangeRates);
			}, [view, subagents.rows, aux, usage, entries, currency, exchangeRates]);
			
			const hasRows = (usage?.rows?.length ?? 0) > 0 || subagents.cards.length > 0 || aux.rows.length > 0 || aux.searches.total > 0;
			// 计费模式跟着「当前正在使用的模型」走：投影的 route 是最近一次请求的
			// 路由，它命中的条目就是此刻在计价的条目。
			const routeProvider = usage?.route?.provider ?? null;
			const routeModel = usage?.route?.model ?? null;
			const routeEntry = useMemo(
				() => routeProvider === null || routeModel === null ? null : matchEntry(entries, routeProvider, routeModel),
				[entries, routeProvider, routeModel],
			);
			// 只有区分峰谷的条目才需要每秒走时；统一单价没有倒计时，让胶囊每秒
			// 重渲染纯属浪费。
			const now = useNow(hasRows && routeEntry?.prices?.offPeak !== undefined);
			const billing = useMemo(() => describeBilling(routeEntry, now), [routeEntry, now]);
			if (!hasRows) return null;
			// 多币种：并列列出每种币的金额（`¥1.23 + $0.56`），配了汇率时再接一个
			// 折算合计（`≈ ¥5.26`）。只有「一条都没配上价」时才说未配置。
			// 数额取 `combined`（含子代理）——胶囊上的钱就是这个会话真正花掉的钱。
			const label = combined.unpricedCount > 0 && combined.totals.length === 0
				? t("pill.unpriced")
				: [totalsText(combined, false), convertedText(combined, false)].filter(part => part !== null).join(" ");
			// 计费模式永远是第一段；区分峰谷时再接上当前时段与剩余时间。
			const billingParts = [];
			if (billing !== null) {
				billingParts.push({
					key: "mode",
					className: S.mode,
					text: t(billing.split ? "pill.modeSplit" : "pill.modeFlat"),
				});
				if (billing.split) {
					billingParts.push({
						key: "tariff",
						className: S.tariff,
						tariff: billing.tariff,
						text: t(billing.tariff === "offPeak" ? "pill.tariffOffPeak" : "pill.tariffPeak"),
					});
					if (billing.remainingMs !== null) {
						billingParts.push({
							key: "remaining",
							className: S.countdown,
							text: t("pill.remaining", { time: formatCountdown(billing.remainingMs) }),
						});
					} else {
						// 算不出下一次切换（例如例外日期把下一次高峰推到推导上界之外）时
						// 显示「未知」而不是整段消失——消失会让用户以为规则坏了。
						billingParts.push({
							key: "remaining",
							className: S.countdown,
							"data-unknown": "true",
							text: t("pill.remainingUnknown"),
						});
					}
				}
			}
			// `aria-label` 会盖掉按钮里的可见文本，因此把这几段一并拼进去。
			// 金额用精确值并按多币种并列，屏读用户同样能听到每种币各自多少。
			// 口径与可见金额一致：用 `combined`（含子代理），否则屏读用户听到的总额
			// 会比屏幕上少掉子代理那部分。
			const aria = t("pill.aria", {
				value: [totalsText(combined, true), convertedText(combined, true)].filter(part => part !== null).join(" "),
			})
				+ billingParts.map(part => " · " + part.text).join("");
			return el("span", { ref: anchorRef, className: S.root },
				el("button", {
					type: "button",
					className: S.pill,
					"data-active": open ? "true" : undefined,
					"data-unpriced": combined.unpricedCount > 0 ? "true" : undefined,
					"aria-haspopup": "dialog",
					"aria-expanded": open,
					"aria-label": aria,
					onClick: () => {
						const next = !open;
						setOpen(next);
						// 打开时重新拉取：路由建议来自实时配置，可能在上次拉取之后变了。
						if (next) void pricing.load(true);
					},
				},
					icon(IconDatabase),
					el("span", { className: S.text },
						el("span", { className: S.amount }, label),
						billingParts.flatMap(part => [
							el("span", { key: part.key + "-sep", className: S.sep }, "·"),
							el("span", { key: part.key, className: part.className, "data-tariff": part.tariff }, part.text),
						]),
						view.unpricedCount > 0 ? el("span", { className: S.sep }, "·" + t("pill.unpricedShort", { count: view.unpricedCount })) : null,
					),
				),
				open
					? createPortal(el("div", {
						ref: panelRef,
						className: S.panel,
						role: "dialog",
						"aria-label": t("panel.title"),
						// 宽度随标签页变化（明细窄、价格设置宽），因此标签页也是定位的依赖。
						"data-tab": tab,
						style: position ?? MEASURE_STYLE,
					},
						el("div", { className: S.panelHeader },
							el("span", { className: S.panelTitle }, icon(IconDatabase), t("panel.title")),
							el("span", { className: S.panelActions },
								el("button", { type: "button", className: S.iconButton, title: t("panel.close"), onClick: close }, "✕"),
							),
						),
						el("div", { className: S.tabs },
							el("button", {
								type: "button",
								className: S.tab,
								"data-active": tab === "detail" ? "true" : undefined,
								onClick: () => setTab("detail"),
							}, t("panel.tabDetail")),
							el("button", {
								type: "button",
								className: S.tab,
								"data-active": tab === "pricing" ? "true" : undefined,
								onClick: () => setTab("pricing"),
							}, t("panel.tabPricing")),
						),
						el("div", { className: S.body },
							tab === "detail"
								? el(FeeDetail, {
									view,
									total: combined,
									subagents: { ...subagents, error: children.error },
									aux,
									exchangeRates,
									t,
									pricingError: store.error,
									onConfigure: () => setTab("pricing"),
								})
								: el(PricingEditor, { pricing, t, onOverlayToggle: trackOverlay }),
						),
					), document.body)
					: null,
			);
		}

		/** dsh 设置中的「Token 费用」页。 */
		function TokenFeeSettingsSection({ t, pricing }) {
			return el("div", { className: S.settings },
				el("p", { className: S.sectionHint }, t("settings.intro")),
				el(PricingEditor, { pricing, t }),
			);
		}

		//#endregion

		//#region 字典
		const NS = "token-fee";
		const zh = {
			"pill.aria": "本会话花费 {value}",
			"pill.unpriced": "未配置价格",
			"pill.unpricedShort": "{count} 项未定价",
			"pill.modeFlat": "计费模式：统一",
			"pill.modeSplit": "计费模式：峰谷",
			"pill.tariffPeak": "当前时段：高峰",
			"pill.tariffOffPeak": "当前时段：空闲",
			"pill.remaining": "剩余时间：{time}",
			"pill.remainingUnknown": "剩余时间未知",
			"panel.title": "本会话花费",
			"panel.close": "关闭",
			"panel.tabDetail": "费用明细",
			"panel.tabPricing": "价格设置",
			"detail.empty": "本会话还没有产生计费用量。",
			"detail.cardTokens": "{tokens} token",
			"detail.toggleModel": "展开或收起 {model} 的分桶明细",
			"detail.totalLabel": "合计",
			"detail.totalLabelWithSubagents": "合计（含子代理）",
			"detail.totalLabelWithAux": "合计（含辅助花费）",
			"detail.totalLabelWithSubagentsAndAux": "合计（含子代理与辅助花费）",
			"subagents.title": "子代理（{count}）",
			"subagents.toggle": "展开或收起 {label} 的用量明细",
			"subagents.unreadable": "读不到用量",
			"subagents.missing": "{count} 个子代理的用量暂时读不到，未计入合计。",
			"subagents.truncated": "子代理数量超过单次查询上限，另有 {count} 个未统计。",
			"subagents.noUsage": "未产生用量",
			"subagents.nested": "含 {count} 个嵌套",
			"detail.auxTitle": "其他花费",
			"detail.auxAutoReview": "自动审核",
			"detail.auxSearch": "搜索",
			"detail.auxOther": "辅助调用（{purpose}）",
			"detail.auxCalls": "{count} 次",
			"detail.auxSearchNoPrice": "未配置单价",
			"detail.auxSearchUnpriced": "另有 {count} 次未配置单价",
			"editor.searchPricesTitle": "搜索单价（每次搜索）",
			"editor.searchPricesHint": "按搜索提供方分别计价。内置价只对应 DeepSeek 官方 Search API（提供方 deepseek-search-api：每 1,000 次成功请求 5 元 = 0.005 元/次），不会套用到其他搜索提供方；旧版 Messages 搜索（deepseek-official）或第三方搜索 API 如需计价请自行添加。",
			"editor.searchPriceProvider": "搜索提供方 id",
			"editor.searchPriceLabel": "每次单价",
			"editor.searchPriceCurrency": "币种",
			"editor.searchPriceBuiltin": "内置价",
			"editor.searchPriceOverridden": "已覆盖内置价",
			"editor.searchPriceReset": "恢复内置",
			"editor.searchPriceRemove": "删除",
			"editor.searchPriceNewProvider": "添加提供方 id",
			"editor.searchPriceAdd": "添加",
			"editor.searchPriceInvalid": "「{provider}」的搜索单价无效：需要非负数字与三字母币种",
			"editor.searchPriceNoProvider": "搜索提供方的 id 不能为空",
			"editor.searchPriceDuplicate": "搜索提供方「{provider}」已存在",
			"subagents.error": "子代理用量读取失败：{message}",
			"detail.totalExact": "精确金额 {value} · 共 {tokens} tokens",
			"detail.unpriced": "未配置价格",
			"detail.noPrice": "缺少价目条目",
			"detail.wildcard": "通配条目",
			"detail.tariffSplit": "区分峰谷",
			"detail.flatBadge": "{tokens} 未记录时段",
			"detail.flatNote": "有 {tokens} tokens 是在峰谷规则生效之前记录的，插件无法判断它们属于哪个时段，现按高峰价计入。改一次价格配置即可让历史重新计算。",
			"detail.unpricedNote": "有 {count} 个模型没有匹配到价目条目，其用量未计入合计。",
			"detail.configure": "去配置价格",
			"detail.convertedNote": "外币已按汇率折算：{rates}。折算合计是参考值，不是实际入账金额。",
			"detail.missingRate": "另有 {value} 未折算进合计：未配置 {codes} 的汇率。在插件配置里加 exchangeRates 即可并入。",
			"detail.groupMeta": "{tokens} tokens · {value}",
			"bucket.input": "缓存未命中",
			"bucket.cacheRead": "缓存命中",
			"bucket.cacheWrite": "缓存写入",
			"bucket.output": "输出",
			"editor.loading": "正在读取价目表…",
			"editor.fileHint": "用户价目表：{path}（可直接编辑该文件，保存后立即生效）",
			"editor.entriesTitle": "自定义价目条目",
			"editor.entriesHint": "按供应商与模型精确匹配；供应商或模型填 * 表示通配。内置条目始终只读，同身份的条目会覆盖内置价格。",
			"editor.addEntry": "新增条目",
			"editor.newEntry": "新条目",
			"editor.noEntries": "还没有自定义条目；下面的内置条目正在生效。",
			"editor.providerEmpty": "（未填供应商）",
			"editor.entryCount": "{count} 条",
			"editor.toggleProvider": "展开或折叠 {provider}",
			"editor.provider": "供应商 provider",
			"editor.model": "模型 model",
			"editor.untitledModel": "未命名模型",
			"editor.invalidPriceHint": "不是有效的非负数字，保存时会按 0 处理",
			"editor.savedWithCorrections": "已保存。以下输入不是有效的非负数字，已按 0 保存：{fields}",
			"editor.toggleOptions": "展开{label}候选列表",
			"editor.noProviderOptions": "尚未配置任何供应商；请直接输入 provider id。",
			"editor.noModelOptions": "没有可选的模型；请直接输入模型 id。",
			"editor.errorNoModel": "{entry} 还没有填模型 id。",
			"editor.errorNoSchedule": "{entry} 勾选了「区分峰谷」但没有选择峰谷规则。",
			"editor.listSeparator": "、",
			"editor.dayRange": "{from} 至 {to}",
			"editor.dirtyHint": "修改后请点「保存」写入文件。",
			"editor.unsavedDraft": "有未保存的修改（切标签或关面板后会保留）。",
			"editor.resetConfirm": "恢复内置价目会删除用户价目表文件（token-fee.json），其中的自定义条目、规则与汇率都会丢失，且无法撤销。确定继续吗？",
			"editor.saveFailed": "保存失败",
			"editor.fileBroken": "文件无效，已暂停保存",
			"editor.fileBrokenHint": "当前价目表文件读不出来，编辑器里显示的是空草稿；此时保存会把整份文件覆盖成空表，所以「保存」与「恢复内置价目」已禁用。请先修好文件（改完会自动重新读取），或点「放弃修改并重新载入」重试。",
			"editor.currency": "币种",
			"editor.schedule": "峰谷规则",
			"editor.scheduleNone": "不区分峰谷",
			"editor.prices": "单价（每百万 token）",
			"editor.peakPrices": "高峰单价（每百万 token）",
			"editor.offPeakPrices": "空闲单价（每百万 token）",
			"editor.splitTariff": "该条目区分高峰/空闲价格",
			"editor.remove": "删除",
			"editor.schedulesTitle": "峰谷规则",
			"editor.schedulesHint": "规则可被多条价目引用；修改一处即对该规则下的全部条目生效。时间为该时区的当地时间，区间为左闭右开。",
			"editor.addSchedule": "新增规则",
			"editor.timezone": "时区",
			"editor.peakDays": "高峰星期",
			"editor.peakWindows": "高峰时段",
			"editor.holidays": "法定节假日",
			"editor.holidaysNone": "不排除",
			"editor.holidaysHint": "选中的节假日集合里，那些日期不算高峰（即使落在高峰星期）。数据随插件发布，逐年更新。",
			"editor.addWindow": "新增时段",
			"editor.builtinSchedule": "内置规则",
			"editor.builtinScheduleOverridden": "内置规则 · 已覆盖",
			"editor.revertSchedule": "恢复内置",
			"editor.customSchedule": "自定义规则",
			"editor.scheduleName": "规则名称",
			"editor.errorRuleNameEmpty": "规则名称不能为空。",
			"editor.errorRuleNameTaken": "已有同名规则，请换一个名字。",
			"editor.errorUnknownSchedule": "{entry} 引用的规则已不存在，请重新选择。",
			"editor.hour": "时",
			"editor.minute": "分",
			"editor.windowInvalid": "结束需晚于开始",
			"editor.errorNoWindow": "规则 {rule} 至少要有一个高峰时段。",
			"editor.errorWindowFormat": "规则 {rule} 的第 {index} 个高峰时段没填全（时 00–23、分 00–59）。",
			"editor.errorWindowOrder": "规则 {rule} 的第 {index} 个高峰时段必须结束得比开始晚。",
			"editor.builtinTitle": "内置价目（只读）",
			"editor.builtinHint": "插件内置 DeepSeek 官方定价：每个模型一条，同时覆盖官方 API（deepseek-official）与「DeepSeek 账号」（deepseek-account）两条路由；其他供应商请在上方自行添加条目。",
			"editor.builtinEntry": "内置",
			"editor.configLayer": "另有 {entries} 条价目与 {currencies} 个币种的汇率来自插件配置（cordis.yml），参与计价但不在本页展示。",
			"editor.customFlat": "自定义 · 统一单价",
			"editor.customSplit": "自定义 · 区分峰谷",
			"editor.edit": "编辑",
			"editor.collapse": "完成",
			"editor.invalidPriceShort": "—",
			"editor.tariffPeak": "高峰",
			"editor.tariffOffPeak": "空闲",
			"editor.tariffFlat": "单价",
			"editor.save": "保存",
			"editor.saving": "保存中…",
			"editor.saved": "已保存。",
			"editor.discard": "放弃修改并重新载入",
			"editor.reset": "已恢复内置价目。",
			"editor.resetDefaults": "恢复内置价目",
			"settings.nav": "Token 费用",
			"settings.intro": "为每个供应商与模型配置 token 单价，并设置高峰/空闲时段判定规则。会话花费显示在输入框下方。",
			"weekday.sun": "日",
			"weekday.mon": "一",
			"weekday.tue": "二",
			"weekday.wed": "三",
			"weekday.thu": "四",
			"weekday.fri": "五",
			"weekday.sat": "六",
			// 摘要用的全称：星期按钮上放得下单字，摘要里放不下语境。
			"weekdayLong.sun": "周日",
			"weekdayLong.mon": "周一",
			"weekdayLong.tue": "周二",
			"weekdayLong.wed": "周三",
			"weekdayLong.thu": "周四",
			"weekdayLong.fri": "周五",
			"weekdayLong.sat": "周六",
		};
		const en = {
			"pill.aria": "Session cost {value}",
			"pill.unpriced": "No price configured",
			"pill.unpricedShort": "{count} unpriced",
			"pill.modeFlat": "Billing: flat",
			"pill.modeSplit": "Billing: peak/off-peak",
			"pill.tariffPeak": "Period: peak",
			"pill.tariffOffPeak": "Period: off-peak",
			"pill.remaining": "Left: {time}",
			"pill.remainingUnknown": "Time left unknown",
			"panel.title": "Session cost",
			"panel.close": "Close",
			"panel.tabDetail": "Cost breakdown",
			"panel.tabPricing": "Pricing",
			"detail.empty": "This session has no billed usage yet.",
			"detail.totalLabel": "Total",
			"detail.totalLabelWithSubagents": "Total (incl. subagents)",
			"detail.totalLabelWithAux": "Total (incl. auxiliary spending)",
			"detail.totalLabelWithSubagentsAndAux": "Total (incl. subagents and auxiliary spending)",
			"subagents.title": "Subagents ({count})",
			"subagents.toggle": "Expand or collapse usage detail for {label}",
			"subagents.unreadable": "usage unavailable",
			"subagents.missing": "Usage for {count} subagent(s) is temporarily unreadable and is not counted in the total.",
			"subagents.truncated": "More subagents than one query can cover; {count} more were not counted.",
			"subagents.noUsage": "no usage",
			"subagents.nested": "incl. {count} nested",
			"detail.auxTitle": "Other spending",
			"detail.auxAutoReview": "Auto review",
			"detail.auxSearch": "Web search",
			"detail.auxOther": "Auxiliary call ({purpose})",
			"detail.auxCalls": "{count} calls",
			"detail.auxSearchNoPrice": "No price configured",
			"detail.auxSearchUnpriced": "{count} more without a price",
			"editor.searchPricesTitle": "Search prices (per search)",
			"editor.searchPricesHint": "Priced per search provider. The built-in price applies only to DeepSeek's official Search API (provider deepseek-search-api: ¥5 per 1,000 successful requests = ¥0.005 per search) and is never applied to other search providers. Add a price below for legacy Messages search (deepseek-official) or any other provider.",
			"editor.searchPriceProvider": "Search provider id",
			"editor.searchPriceLabel": "Price per search",
			"editor.searchPriceCurrency": "Currency",
			"editor.searchPriceBuiltin": "Built-in price",
			"editor.searchPriceOverridden": "Built-in price overridden",
			"editor.searchPriceReset": "Reset to built-in",
			"editor.searchPriceRemove": "Remove",
			"editor.searchPriceNewProvider": "New provider id",
			"editor.searchPriceAdd": "Add",
			"editor.searchPriceInvalid": "Invalid search price for \"{provider}\": a non-negative number and a 3-letter currency are required",
			"editor.searchPriceNoProvider": "Search provider id cannot be empty",
			"editor.searchPriceDuplicate": "Search provider \"{provider}\" already exists",
			"subagents.error": "Reading subagent usage failed: {message}",
			"detail.cardTokens": "{tokens} tokens",
			"detail.toggleModel": "Expand or collapse the per-bucket detail for {model}",
			"detail.totalExact": "Exact {value} · {tokens} tokens",
			"detail.unpriced": "Unpriced",
			"detail.noPrice": "No matching entry",
			"detail.wildcard": "Wildcard entry",
			"detail.tariffSplit": "Peak/off-peak",
			"detail.flatBadge": "{tokens} without a period",
			"detail.flatNote": "{tokens} tokens were recorded before the peak/off-peak rule applied, so the plugin cannot tell which period they belong to; they are counted at the peak price. One pricing edit makes the history recompute.",
			"detail.unpricedNote": "{count} model(s) matched no pricing entry; their usage is excluded from the total.",
			"detail.configure": "Configure pricing",
			"detail.convertedNote": "Foreign currencies are converted at your configured rates: {rates}. The converted total is a reference figure, not an actual charge.",
			"detail.missingRate": "{value} is not included in the total: no rate is configured for {codes}. Add exchangeRates to the plugin config to fold it in.",
			"detail.groupMeta": "{tokens} tokens · {value}",
			"bucket.input": "Cache miss",
			"bucket.cacheRead": "Cache hit",
			"bucket.cacheWrite": "Cache write",
			"bucket.output": "Output",
			"editor.loading": "Loading pricing…",
			"editor.fileHint": "User pricing file: {path} (edit it directly; changes apply immediately)",
			"editor.entriesTitle": "Custom entries",
			"editor.entriesHint": "Matched by provider and model; use * as a wildcard. Built-in entries stay read-only, and an entry with the same identity overrides them.",
			"editor.addEntry": "Add entry",
			"editor.newEntry": "New entry",
			"editor.noEntries": "No custom entries yet; the built-in entries below apply.",
			"editor.providerEmpty": "(no provider yet)",
			"editor.entryCount": "{count}",
			"editor.toggleProvider": "Expand or collapse {provider}",
			"editor.provider": "Provider",
			"editor.model": "Model",
			"editor.untitledModel": "Untitled model",
			"editor.invalidPriceHint": "Not a valid non-negative number; saved as 0",
			"editor.savedWithCorrections": "Saved. These inputs were not valid non-negative numbers and were saved as 0: {fields}",
			"editor.toggleOptions": "Show {label} suggestions",
			"editor.noProviderOptions": "No provider configured yet; type the provider id directly.",
			"editor.noModelOptions": "No model suggestions; type the model id directly.",
			"editor.errorNoModel": "{entry} has no model id yet.",
			"editor.errorNoSchedule": "{entry} has separate peak/off-peak prices but no schedule selected.",
			"editor.listSeparator": ", ",
			"editor.dayRange": "{from} to {to}",
			"editor.dirtyHint": "Click Save to write changes to the file.",
			"editor.unsavedDraft": "Unsaved changes (kept when you switch tabs or close the panel).",
			"editor.resetConfirm": "Restoring built-in pricing deletes the user pricing file (token-fee.json), including its custom entries, rules and exchange rates. This cannot be undone. Continue?",
			"editor.saveFailed": "Save failed",
			"editor.fileBroken": "Invalid file, saving paused",
			"editor.fileBrokenHint": "The pricing file cannot be read right now, so the editor shows an empty draft; saving would overwrite the whole file with an empty table, which is why Save and Restore built-in pricing are disabled. Fix the file first (it is re-read automatically), or click Discard and reload to retry.",
			"editor.currency": "Currency",
			"editor.schedule": "Tariff schedule",
			"editor.scheduleNone": "Flat price",
			"editor.prices": "Unit price (per million tokens)",
			"editor.peakPrices": "Peak unit price (per million tokens)",
			"editor.offPeakPrices": "Off-peak unit price (per million tokens)",
			"editor.splitTariff": "This entry has separate peak/off-peak prices",
			"editor.remove": "Remove",
			"editor.schedulesTitle": "Tariff schedules",
			"editor.schedulesHint": "Schedules are shared by name; editing one updates every entry that references it. Times are local to the timezone, half-open intervals.",
			"editor.addSchedule": "Add schedule",
			"editor.timezone": "Timezone",
			"editor.peakDays": "Peak weekdays",
			"editor.peakWindows": "Peak windows",
			"editor.holidays": "Public holidays",
			"editor.holidaysNone": "None excluded",
			"editor.holidaysHint": "Dates in the selected holiday set are not peak, even when they fall on a peak weekday. The data ships with the plugin and is updated yearly.",
			"editor.addWindow": "Add window",
			"editor.builtinSchedule": "Built-in",
			"editor.builtinScheduleOverridden": "Built-in · overridden",
			"editor.revertSchedule": "Restore built-in",
			"editor.customSchedule": "Custom",
			"editor.scheduleName": "Rule name",
			"editor.errorRuleNameEmpty": "A rule name cannot be empty.",
			"editor.errorRuleNameTaken": "Another rule already uses that name.",
			"editor.errorUnknownSchedule": "{entry} references a rule that no longer exists; pick another one.",
			"editor.hour": "Hour",
			"editor.minute": "Minute",
			"editor.windowInvalid": "End must be after start",
			"editor.errorNoWindow": "Rule {rule} needs at least one peak window.",
			"editor.errorWindowFormat": "Rule {rule} window {index} is incomplete (hour 00–23, minute 00–59).",
			"editor.errorWindowOrder": "Rule {rule} window {index} must end after it starts.",
			"editor.builtinTitle": "Built-in pricing (read-only)",
			"editor.builtinHint": "The plugin ships DeepSeek's official pricing: one entry per model, covering both the official API (deepseek-official) and \"DeepSeek Account\" (deepseek-account); add your own entries above for every other provider.",
			"editor.builtinEntry": "Built-in",
			"editor.configLayer": "{entries} entries and exchange rates for {currencies} currencies come from the plugin config (cordis.yml); they are priced in but not shown on this page.",
			"editor.customFlat": "Custom · flat",
			"editor.customSplit": "Custom · peak/off-peak",
			"editor.edit": "Edit",
			"editor.collapse": "Done",
			"editor.invalidPriceShort": "—",
			"editor.tariffPeak": "Peak",
			"editor.tariffOffPeak": "Off-peak",
			"editor.tariffFlat": "Flat",
			"editor.save": "Save",
			"editor.saving": "Saving…",
			"editor.saved": "Saved.",
			"editor.discard": "Discard and reload",
			"editor.reset": "Built-in pricing restored.",
			"editor.resetDefaults": "Restore built-in pricing",
			"settings.nav": "Token cost",
			"settings.intro": "Configure per-provider, per-model token prices and the peak/off-peak schedule. Session cost appears under the composer.",
			"weekday.sun": "Sun",
			"weekday.mon": "Mon",
			"weekday.tue": "Tue",
			"weekday.wed": "Wed",
			"weekday.thu": "Thu",
			"weekday.fri": "Fri",
			"weekday.sat": "Sat",
			"weekdayLong.sun": "Sunday",
			"weekdayLong.mon": "Monday",
			"weekdayLong.tue": "Tuesday",
			"weekdayLong.wed": "Wednesday",
			"weekdayLong.thu": "Thursday",
			"weekdayLong.fri": "Friday",
			"weekdayLong.sat": "Saturday",
		};
		//#endregion

		//#region 插件主体
		/** 客户端插件需要的服务。 */
		const inject = ["slots", "locale"];

		/**
		 * 客户端插件入口：注册字典、输入框下方的费用胶囊，以及设置页。
		 * @param ctx - 客户端根上下文。
		 */
		function apply(ctx) {
			ctx.effect(installStyles, "token-fee: stylesheet");
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "token-fee: dictionaries");
			const t = ctx.locale.bind(NS);
			const pricing = createPricingApi();

			ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
				name: "conversation.composer.dock",
				id: "token-fee",
				order: 5,
				locale: NS,
				inject: () => ({ pricing }),
			}, TokenFeePill));

			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "token-fee",
				order: 30,
				label: () => t("settings.nav"),
				locale: NS,
				inject: () => ({ pricing }),
			}, TokenFeeSettingsSection));
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		exports.adoptPricing = adoptPricing;
		exports.auxViews = auxViews;
		exports.addCurrencyCost = addCurrencyCost;
		exports.currencySummary = currencySummary;
		exports.withHostDefaults = withHostDefaults;
		exports.createPricingApi = createPricingApi;
		exports.PricingEditor = PricingEditor;
		exports.formatMoney = formatMoney;
		exports.rememberDraft = rememberDraft;
		exports.shouldDismissOnEscape = shouldDismissOnEscape;
		exports.isInsideRoots = isInsideRoots;
		exports.computeView = computeView;
		exports.FeeDetail = FeeDetail;
		exports.ModelCard = ModelCard;
		exports.ProviderGroup = ProviderGroup;
		exports.entryGroupList = entryGroupList;
		exports.PriceCard = PriceCard;
		exports.EntryEditor = EntryEditor;
		exports.entryGroups = entryGroups;
		exports.prependEntry = prependEntry;
		exports.describeBilling = describeBilling;
		exports.tariffAt = tariffAt;
		exports.tariffOf = tariffOf;
		exports.tariffStateAt = tariffStateAt;
		exports.formatCountdown = formatCountdown;
		exports.formatCompactTokens = formatCompactTokens;
		exports.supportedTimezones = supportedTimezones;
		exports.timezoneOffsetMinutes = timezoneOffsetMinutes;
		exports.formatUtcOffset = formatUtcOffset;
		exports.timezoneLabel = timezoneLabel;
		exports.toPriceBlock = toPriceBlock;
		exports.applyPriceDraft = applyPriceDraft;
		exports.applySplitToggle = applySplitToggle;
		exports.applyScheduleChoice = applyScheduleChoice;
		exports.buildSavePayload = buildSavePayload;
		exports.collectProblems = collectProblems;
		exports.subagentViews = subagentViews;
		exports.sanitizeClock = sanitizeClock;
		exports.clockParts = clockParts;
		exports.padClock = padClock;
		exports.ScheduleEditor = ScheduleEditor;
		exports.RuleCard = RuleCard;
		exports.scheduleSummary = scheduleSummary;
		exports.priceNumber = priceNumber;
		exports.blankEntry = blankEntry;
		exports.panelPosition = panelPosition;
		return module.exports;
	}
});
