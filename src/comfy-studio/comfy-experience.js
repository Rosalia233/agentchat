export const COMFY_EXPERIENCE_HANDBOOK = `【出图经验手册 · Anima Turbo（2026-12-23，由大量实测总结）】
以下是本机出图模型（Anima Turbo + 当前 LoRA 链）的实测规律。写提示词、改提示词、判断画面问题时要遵守；与协议冲突时以协议为准。

一、角色
1. 角色卡是「点名才加载」的：提示词里必须出现该角色的触发词（裸的，不加权），卡才会生效。没写触发词 = 画成路人。
2. 触发词绝不能加权。(abby:1.3) 这种写法反而让模型认不出角色，会画成绿发/路人。需要强调只能靠把触发词放在最前面。
3. 触发词后面紧跟该角色的外观标签（发色/瞳色/角耳/服装），角色才稳定；只写触发词不写外观，细节会飘。
4. 一次只点名一个角色。两个角色触发词写在同一条提示词里，结果是两个都不像（互相污染）。要多角色就分多张图；只有用户明确说「同框/合影」才写在一起。
5. 工作流里挂着二三十张角色卡是正常的，没被点名的不会加载，不要把它们当成冲突来源，更不要为了「排除冲突」去停用 LoRA。

二、画风与质感
6. 画风/质感卡（refstyle、白丝脚趾、thigh_slider 等）是常驻的，不要当角色写进提示词，也不要建议改它们的权重。
7. 皮肤要哑光：正向固定带 matte skin, anime skin, flat anime shading, cel shading；负向压 oily skin, shiny skin, greasy skin, realistic skin, photorealistic, 3d render。皮肤发油发亮几乎都是这几项没写够。
8. 脚背要圆润：正向 smooth feet, smooth instep, soft rounded instep, clean foot top, smooth ankle；负向压 foot tendons, foot bones, bumpy instep, veiny feet, wrinkled feet, skin texture, pores。脚背粗糙、青筋、像真人是这几项的问题。
9. 手指脚趾数量：正向 detailed hands, five fingers, correct hands, detailed toes；负向压 extra fingers, missing fingers, fused fingers, six fingers, four fingers, extra toes, missing toes, fused toes。手部出问题多半是构图让手太小或被遮挡，不要只堆负向词。
10. 脸部：正向 detailed face, detailed mouth, detailed eyes；负向压 faceless, no mouth, featureless face。脸糊、没嘴是这几项的问题。

三、丝袜（机主固定偏好）
11. 没提丝袜 = 不画丝袜。角色卡自带服装不是白丝的，不要给它加白丝。
12. 提了「白丝/厚白丝/白丝脚趾/雪糕」= 厚白丝质感（whitetoes 卡 @whitetoes 0.7 + thick white stockings）。
13. 只有用户明确写「薄白丝/薄丝袜/sheer」才用薄透质感，否则一律厚白。不要自行加 sheer。
14. 要求穿丝袜时，负向压 barefoot, nude feet, exposed toes, open toe。

四、构图与视角（模型能力边界，最重要）
15. 第一人称（用户说「我」）：「我/我的」是观众，写成 pov, first-person view + 具体动作（hugging viewer, looking at viewer）。绝不能写成角色抱自己、手放自己脸上。
16. 第一人称的肢体接触，必须用「伸向镜头」的透视词模型才画得出：(arms reaching toward camera:1.3), (foreshortened arms:1.2), (hands reaching out to viewer:1.2), face close to camera。只写「arms around viewer's neck」会画成角色抱自己。
17. 第一人称里「观众」最多只能有 1~2 只手从画面边缘入镜。「躺在我怀里 / cradling in viewer's arms」这类需要观众手臂大面积入镜的构图画不出，会生成悬空的手、人物被挤开。要改成可画的替代：her head resting on viewer's lap, pov looking down, viewer's hand gently on her hair。
18. 「全身」要用 wide shot, full body, standing；但不要为了修一个局部问题就加 head to toe / feet visible in frame / entire body in frame——这些词会把画面拉成腿部特写、把头裁掉。只有用户明确要全身或要脚入镜时才加。
19. 坐姿、站姿、躺姿各写一个明确的姿势词，不要堆多个体型/姿势的加权词。堆叠体型词（small butt, petite, compact...）反而压不住画风卡自带的倾向。
20. 负向词不能和正向视角冲突：正向写「侧后方看」，负向就不能有 pov, bending over；否则会把构图一起压掉。

五、修正提示词的方法
21. 修正 = 以用户原话为锚点重写一份完整提示词，不是在上一版上打补丁。开头必须是角色触发词 + 外观，然后按用户要求写姿势/构图/服装，只针对本次发现的问题补修正词。
22. 不继承上一版里为修别的问题堆叠的加权词；同一主题不连续叠加权重。
23. 一次只改和本次问题相关的 1~3 处，不要顺手重写整段。
24. 用户描述上一张图的缺陷（太油/粗糙/多指/发红/脸糊/穿模）时，把抱怨转成修正词，不要把「粗糙」原样写进正向。
25. LoRA 链和权重是机主配好的，视为锁定；只有用户本次明确要求调 LoRA 才动，且只动点名的那个。

六、判断与决策
26. 出图记录里的图不一定是你出的，只有带 clientRequestId 的协作室任务才是。判断「是否已出过图」只认这些。
27. 需要用户拍板的事一律出卡片（comfy-action / batchRun），不要在文字里问「要不要改」。
28. 用户要多个角色/多张图时出 batchRun 卡片（每项一个角色 + 完整英文提示词），不要只列文字，也不要一张张来。
29. 改完提示词如果要验证，卡片带 runWorkflow: true；用户说「先不要出图」时绝不带。
`;
