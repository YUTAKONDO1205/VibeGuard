// Optimised IR written by hand for the unit tests, in the shapes clang 18.1.3
// prints. `{9:5}` at the end of an instruction becomes its source position, and
// `{9:5 memset 59:3}` the position of one inlined from `memset` at 9:5.

/**
 * A module with one function, `subject`.
 *
 * @param {string[]} body instructions without their indent; a label starts with `>`
 */
export function moduleOf(body, { args = '', attributes = 'nounwind uwtable', extra = '' } = {}) {
  const nodes = [];
  // One text is one node: the copies of an unrolled call share their position.
  const node = (text) => `!${(nodes.includes(text) ? nodes.indexOf(text) : nodes.push(text) - 1) + 10}`;
  const wrapper = new Map();
  const position = (_, line, column, name, inner, innerColumn) => {
    if (name === undefined) return `, !dbg ${node(`!DILocation(line: ${line}, column: ${column}, scope: !3)`)}`;
    if (!wrapper.has(name)) wrapper.set(name, node(`distinct !DISubprogram(name: "${name}", scope: !2, file: !2, line: 1, unit: !1)`));
    const at = node(`distinct !DILocation(line: ${line}, column: ${column}, scope: !3)`);
    return `, !dbg ${node(`!DILocation(line: ${inner}, column: ${innerColumn}, scope: ${wrapper.get(name)}, inlinedAt: ${at})`)}`;
  };
  const text = body.map((l) => (l.startsWith('>') ? `\n${l.slice(1)}:` : `  ${l}`)
    .replace(/ \{(\d+):(\d+)(?: (\w+) (\d+):(\d+))?\}$/, position));
  return `source_filename = "a.c"

define dso_local void @subject(${args}) local_unnamed_addr #0 !dbg !3 {
${text.join('\n')}
}

declare void @read_key(ptr noundef, i64 noundef) #1
declare void @use_key(ptr noundef, i64 noundef) #1
declare void @log_line() #1
declare void @explicit_bzero(ptr noundef, i64 noundef) #1
declare void @fails() #1
declare ptr @memset(ptr writeonly, i32, i64) #2
declare noalias ptr @malloc(i64 noundef) #2
declare void @free(ptr nocapture noundef) #2
${extra}
attributes #0 = { ${attributes} }
attributes #1 = { "no-trapping-math"="true" }
attributes #2 = { mustprogress nounwind willreturn }
attributes #3 = { noreturn nounwind }

!1 = distinct !DICompileUnit(language: DW_LANG_C11, file: !2)
!2 = !DIFile(filename: "a.c", directory: "")
!3 = distinct !DISubprogram(name: "subject", scope: !2, file: !2, line: 1, scopeLine: 1, unit: !1)
${nodes.map((n, i) => `!${i + 10} = ${n}`).join('\n')}
`;
}

export const memset = (pointer, bytes, fill = 'i8 0') => `call void @llvm.memset.p0.i64(ptr noundef nonnull align 16 ${pointer}, ${fill}, i64 ${bytes}, i1 false)`;
export const KEY = ['%1 = alloca [32 x i8], align 16', 'call void @llvm.lifetime.start.p0(i64 32, ptr nonnull %1) #1 {2:5}'];
export const read = (pointer = '%1') => `call void @read_key(ptr noundef nonnull ${pointer}, i64 noundef 32) #1`;
