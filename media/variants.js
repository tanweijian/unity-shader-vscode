const vscode = acquireVsCodeApi()
const byId = (id) => document.getElementById(id)
const groups = byId('groups')
const filter = byId('filter')
let model

function send(action, extra = {}) {
  if (model) vscode.postMessage({ action, target: model.target, ...extra })
}

function options(parent, name, choices, change) {
  for (const { value, label } of choices) {
    const item = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = name
    input.value = value
    input.onchange = () => change(value)
    const text = document.createElement('span')
    text.textContent = label
    item.append(input, text)
    parent.append(item)
  }
}

function selectKeyword(row, value) {
  for (const button of row.children) {
    button.setAttribute('aria-pressed', String(button.value === value))
  }
}

function groupRow(group, index) {
  const row = document.createElement('div')
  row.className = 'row'
  row.setAttribute('role', 'group')
  const optional = group.includes('_')
  const names = group.filter((x) => x !== '_')
  row.setAttribute('aria-label', '关键字组 ' + (index + 1) + (optional ? '，可取消选择' : '，必选一项'))
  row.dataset.search = names.join(' ').toLowerCase()
  for (const name of names) {
    const button = document.createElement('button')
    button.textContent = name
    button.value = name
    button.title = optional ? '点击启用，再次点击可关闭本组' : '本组必须选择一个关键字'
    button.onclick = () => {
      const selected = button.getAttribute('aria-pressed') === 'true'
      if (selected && !optional) return
      const value = selected ? '_' : name
      selectKeyword(row, value)
      send('keyword', { index, value })
    }
    row.append(button)
  }
  return row
}

function search() {
  const query = filter.value.toLowerCase().trim()
  let visible = 0
  for (const row of groups.children) {
    row.hidden = !row.dataset.search.includes(query)
    if (!row.hidden) visible++
  }
  byId('count').textContent =
    (query ? visible + ' / ' : '') + model.groups.length + ' 组 · 已启用 ' + model.keywords.length
  byId('empty').hidden = visible > 0
  byId('empty').textContent =
    model.state === 'failed'
      ? '分析失败，请查看语言服务输出'
      : !model.state || model.state === 'analyzing'
        ? '正在读取关键字组…'
        : model.groups.length
          ? '没有匹配的关键字组'
          : '当前阶段没有关键字组'
}

window.addEventListener('message', ({ data }) => {
  if (data?.inactive) {
    model = undefined
    groups.replaceChildren()
    document.querySelector('header').hidden = document.querySelector('footer').hidden = true
    byId('empty').hidden = false
    byId('empty').textContent = '请选择 Shader 或头文件以查看变体'
    return
  }
  if (!Number.isInteger(data?.target) || !Array.isArray(data.groups)) return
  document.querySelector('header').hidden = document.querySelector('footer').hidden = false
  const previous = model
  model = data
  if (previous?.name !== model.name) {
    filter.value = ''
    groups.scrollTop = 0
  }
  byId('file').textContent = model.name.split(/[\\/]/).pop()
  byId('file').title = model.name
  byId('entry').hidden = !model.header
  byId('defines').textContent = '自定义宏 (' + model.defines + ')'
  const stage = byId('stage')
  if (JSON.stringify(previous?.stages) !== JSON.stringify(model.stages)) {
    stage.replaceChildren()
    options(stage, 'stage', model.stages, (value) => send('stage', { value }))
  }
  for (const input of stage.querySelectorAll('input')) input.checked = input.value === model.stage
  if (previous?.target !== model.target) groups.replaceChildren(...model.groups.map(groupRow))
  const enabled = new Set(model.keywords)
  model.groups.forEach((group, i) => {
    const selected = group.find((x) => enabled.has(x)) ?? (group.includes('_') ? '_' : group[0])
    selectKeyword(groups.children[i], selected)
  })
  search()
})
filter.oninput = () => {
  if (model) search()
}
for (const action of ['defines', 'builtins', 'entry', 'reset']) byId(action).onclick = () => send(action)
vscode.postMessage({ action: 'ready' })
