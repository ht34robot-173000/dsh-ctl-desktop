// dsh-ctl-desktop — Client 半边（浏览器）。
//
// 在「设置 → 通用设置」里加一行「开机自启」开关。
//
// 挂载约定（照抄 dsh-turn-reminder 的可用实现，不要凭想象写）：
//   window.__ModuleLoader__.load({ id, factory(require) })
//     → factory 里 require('react')，导出 { inject: ['slots'], apply }
//     → apply(ctx) 内用 ctx.slots.inject(name, fn) + ctx.slots.register(descriptor, render)
//     → register 的第二个参数是**渲染函数**，不是组件类
//
// 注册点选 settings.general.item：它的用途就是"一行不需要独立页面的偏好，
// 由拥有该偏好的功能插件提供"（语言、外观也是这么挂的）。
//
// 状态以宿主回报为准，不做乐观更新 —— 写文件可能失败（权限、杀软），
// 显示一个假的"已开启"比显示失败更糟。
if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: 'dsh-ctl-desktop',
    factory: (require) => {
      'use strict'
      var module = { exports: {} }
      var exports = module.exports
      var React = require('react')

      var API = '/dshctl'

      var CSS = [
        '.dshctl-row{display:flex;align-items:center;justify-content:space-between;gap:16px;',
        'padding:14px 0;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18))}',
        '.dshctl-row:first-child{border-top:0}',
        '.dshctl-label{display:flex;flex-direction:column;gap:3px;min-width:0}',
        '.dshctl-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,#111827)}',
        '.dshctl-hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#6b7280);',
        'word-break:break-all}',
        // 开关：开启态用 button-info-fill。不要用 brand-primary ——
        // 它是随主题反转的前景色，深色主题下会变成接近白色，看起来像"关不掉的白块"。
        '.dshctl-switch{position:relative;flex:0 0 auto;width:40px;height:22px;border-radius:999px;',
        'border:0;padding:0;cursor:pointer;background:var(--dsw-alias-border-l2,rgba(128,128,128,.45));',
        'transition:background .16s ease}',
        '.dshctl-switch[aria-checked="true"]{background:var(--dsw-alias-button-info-fill,#4176e6)}',
        '.dshctl-switch:disabled{opacity:.5;cursor:default}',
        '.dshctl-switch:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#4176e6);outline-offset:2px}',
        '.dshctl-knob{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;',
        'background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);transition:transform .16s ease}',
        '.dshctl-switch[aria-checked="true"] .dshctl-knob{transform:translateX(18px)}',
      ].join('')

      function request(method, path, body) {
        var init = { method: method, credentials: 'same-origin', headers: { accept: 'application/json' } }
        if (body !== undefined) {
          init.headers['content-type'] = 'application/json'
          init.body = JSON.stringify(body)
        }
        return fetch(API + path, init).then(function (response) {
          return response.json().catch(function () { return {} }).then(function (payload) {
            if (!response.ok) {
              throw new Error((payload && (payload.error || payload.reason)) || ('HTTP ' + response.status))
            }
            return payload
          })
        })
      }

      function AutostartRow() {
        var s = React.useState({ loading: true, enabled: false, exe: '', busy: false, error: '' })
        var state = s[0]
        var setState = s[1]

        React.useEffect(function () {
          var alive = true
          request('GET', '/autostart')
            .then(function (payload) {
              if (!alive) return
              var a = (payload && payload.autostart) || {}
              setState({ loading: false, enabled: a.enabled === true, exe: a.exe || '', busy: false, error: '' })
            })
            .catch(function (error) {
              if (!alive) return
              setState({ loading: false, enabled: false, exe: '', busy: false, error: String((error && error.message) || error) })
            })
          return function () { alive = false }
        }, [])

        function toggle() {
          if (state.busy || state.loading) return
          var next = !state.enabled
          setState({ loading: false, enabled: state.enabled, exe: state.exe, busy: true, error: '' })
          request('POST', '/autostart', { action: next ? 'on' : 'off' })
            .then(function (payload) {
              var a = (payload && payload.autostart) || payload || {}
              setState({
                loading: false,
                enabled: a.enabled === true,
                exe: a.exe || '',
                busy: false,
                error: (payload && payload.ok === false)
                  ? String(payload.reason || payload.error || '操作失败')
                  : '',
              })
            })
            .catch(function (error) {
              // 失败时回读真实状态，不把 UI 留在错误的一侧。
              setState({ loading: false, enabled: state.enabled, exe: state.exe, busy: false, error: String((error && error.message) || error) })
            })
        }

        var hint = state.loading
          ? '正在读取…'
          : state.error
            ? state.error
            : state.enabled
              ? (state.exe ? '登录 Windows 时自动启动：' + state.exe : '登录 Windows 时自动启动')
              : '开启后，登录 Windows 时会自动启动 DSH'

        return React.createElement('div', { className: 'dshctl-row' },
          React.createElement('div', { className: 'dshctl-label' },
            React.createElement('div', { className: 'dshctl-title' }, '开机自启'),
            React.createElement('div', { className: 'dshctl-hint' }, hint)
          ),
          React.createElement('button', {
            type: 'button',
            className: 'dshctl-switch',
            role: 'switch',
            'aria-checked': state.enabled ? 'true' : 'false',
            'aria-label': '开机自启',
            disabled: state.loading || state.busy,
            onClick: toggle,
          }, React.createElement('span', { className: 'dshctl-knob' }))
        )
      }

      var inject = ['slots']

      function apply(ctx) {
        var slots = ctx.slots

        if (typeof document !== 'undefined') {
          var tag = document.querySelector('style[data-plugin="dsh-ctl-desktop"]')
          if (!tag) {
            tag = document.createElement('style')
            tag.dataset.plugin = 'dsh-ctl-desktop'
            document.head.appendChild(tag)
          }
          tag.textContent = CSS
        }

        ctx.effect(function () {
          return slots.inject('settings.general.item', function () {
            return slots.register(
              { name: 'settings.general.item', id: 'dsh-ctl-desktop-autostart', order: 40 },
              function (props) { return React.createElement(AutostartRow, props) }
            )
          })
        }, 'dsh-ctl-desktop: autostart row')
      }

      exports.inject = inject
      exports.apply = apply
      return module.exports
    },
  })
}
