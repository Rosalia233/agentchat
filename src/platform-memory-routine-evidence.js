const interval=/(?:平时|平常|通常|平均|一般|日常|(?:每|一)(?:天|周|星期|月|年|晚|早上)|工作日|周末)/u;
const quantity=/(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万半]+)(?:[多余来几])?\s*(公里|千米|小时|分钟|米|里|步|次|趟|圈|页|篇|件|份|杯|瓶|克|公斤|毫升|升)/gu;
const queryUnit=/(公里|千米|小时|分钟|米|里|步|次|趟|圈|页|篇|件|份|杯|瓶|克|公斤|毫升|升)(?:数|量|时长)(?![量级])/gu;
const correction=/(?:说错|记错|误记|记岔|更正|不准|别当真|核对后|重新算|实际(?:是|为)|其实)/u;
const hypothetical=/(?:打算|准备|计划|目标|应该|要是|如果|假如|希望|至少得|别超过|想做到|能不能)/u;
const firstPerson=/(?:^|[，,：:])\s*(?:其实)?我(?!们|俩|家|的|爸|妈|哥|姐|弟|妹|爷|奶|外公|外婆|对象|同事|朋友|同学|室友|邻居|搭档|孩子|儿子|女儿|老板|老师)[^，。！？]{0,28}(?:平时|平常|通常|一般|平均|每|工作日|周末)/u;
const ownContinuation=/(?:平均(?:下来)?|平时|每天)(?:其实|也就|才|大概|大约|只有)/u;
const rejected=/(?:说错|记错|误记|记岔|别当真|不作数|算错|不准)/u;
// Generic counters describe too many unrelated activities to stand in for topic words.
const genericCounter=/^(?:次|趟|圈|页|篇|件|份|杯|瓶|米|里|克|公斤|小时|分钟|升|毫升)$/u;
const activityMeasure=/(?:活动量|运动量|步行|散步|走路|走动|计步)/u;

export function createRoutineEvidenceFinder(query,topic='') {
  const units=new Set([...query.matchAll(queryUnit)].map(match=>match[1]));
  // Broad mobility requests can refer to commonly logged step counts without naming the unit.
  if (activityMeasure.test(topic) && activityMeasure.test(query) && !units.size) units.add('步');
  const terms=[...new Intl.Segmenter('zh-CN',{granularity:'word'}).segment(query)]
    .filter(word=>word.isWordLike && word.segment.length>=2 && !interval.test(word.segment)
      && !/^(?:习惯|情况|经常|大概|相关|具体|怎么|多少|以前|现在)$/u.test(word.segment))
    .map(word=>word.segment);
  if (!units.size && !terms.length) return null;
  return (card,source,now)=>{
    if ((!card.owner_quote && card.record_author!=='owner') || card.inference_pending
        || card.latest_correction || !card.detail_available || !Number.isFinite(card.event_at)
        || card.event_at>now || card.valid_from!=null&&card.valid_from>now || card.valid_to!=null&&card.valid_to<=now) return null;
    const plain=source.replace(/^主人说[:：]\s*/u,'');
    const base=source.length-plain.length;
    let offset=base, previous='', best=null;
    for (const sentence of plain.split(/[。！？\n]/u)) {
      const at=offset;
      offset+=sentence.length+1;
      if (sentence.length>180 || !interval.test(sentence) || hypothetical.test(sentence) || rejected.test(sentence)) { previous=sentence; continue; }
      const measured=[...sentence.matchAll(quantity)];
      const sameUnit=measured.some(match=>units.has(match[1]));
      const topical=terms.some(term=>sentence.includes(term));
      const ownCorrection=ownContinuation.test(sentence) && correction.test(previous) && /(?:^|[，,])(?:之前|前面)?我(?!们)/u.test(previous);
      if (!measured.length || !(topical || sameUnit) || !(firstPerson.test(sentence) || ownCorrection)) { previous=sentence; continue; }
      const revised=correction.test(sentence) || correction.test(previous);
      const strength=(sameUnit?4:0)+(topical?3:0)+(revised?2:0);
      if (!best || strength>best.strength) {
        const begin=revised && !correction.test(sentence) && previous.length<=105 ? at-previous.length-1 : at;
        const distinctiveUnit=measured.some(match=>units.has(match[1]) && !genericCounter.test(match[1]));
        best={offset:begin,end:Math.min(offset-1,begin+198),strength,unitMatch:sameUnit,fallback:distinctiveUnit};
      }
      previous=sentence;
    }
    return best;
  };
}
