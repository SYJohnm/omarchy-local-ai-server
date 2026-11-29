import QtQuick
import qs.Commons
import qs.Commons as Commons

// The bar's mark: a small llama drawn with a soft pencil (round strokes on a
// Canvas, no font glyph). One llama whatever the number of servers; it takes
// the most active state among them:
//   lying     nothing runs               rising    a server starts (blinks)
//   standing  up and idle (an ear moves now and then)
//   grazing   reading a prompt: the row of dots shortens with the percentage
//   galloping generating: the pace of the legs follows the tokens per second
//   sitting   a server crashed and nothing else is up (error colour)
// With several servers, the number that are up is written small beside it.
// Nothing is animated while nothing happens, or under Style.reduceMotion.
Item {
  id: llama
  // Server snapshots, as in root.allStates.
  property var servers: []
  property color ink: Commons.Color.foreground
  property real size: Style.space(18)
  // For a preview of one state; empty follows the servers.
  property string force: ""

  readonly property real u: llama.size / 18
  readonly property bool moving: !Style.reduceMotion && llama.visible
  readonly property int up: llama.servers.filter(function(s) { return !!s.running }).length
  // The fastest generation among the servers, tokens per second.
  readonly property real rate: llama.servers.reduce(function(m, s) {
    return Math.max(m, s.running ? Number(s.tokensPerSec) || 0 : 0) }, 0)
  readonly property var reader: {
    for (var i = 0; i < llama.servers.length; i++)
      if (llama.servers[i].running && llama.servers[i].ppActive) return llama.servers[i]
    return null
  }
  readonly property string pose: llama.force !== "" ? llama.force
    : llama.rate > 0 ? "galloping"
    : llama.reader !== null ? "grazing"
    : llama.servers.some(function(s) { return !!s.starting }) ? "rising"
    : llama.up > 0 ? "standing"
    : llama.servers.some(function(s) { return !!s.failed }) ? "sitting"
    : "lying"
  // How much of the prompt is left to eat, 0..1; unknown counts as all of it.
  readonly property real uneaten: {
    var p = llama.reader ? Number(llama.reader.ppPercent) : (llama.force === "grazing" ? 40 : -1)
    return p >= 0 ? Math.max(0, 1 - p / 100) : 1
  }
  readonly property color tone: llama.pose === "sitting" ? Commons.Color.urgent
    : (llama.pose === "galloping" || llama.pose === "grazing") ? Commons.Color.accent
    : llama.ink

  width: 26 * llama.u
  height: llama.size
  opacity: llama.pose === "lying" ? 0.6 : 1

  // Where the legs are in their stride, 0..1, and the ear's tilt.
  property real stride: 0
  property real ear: 0
  Timer {
    // Steps per second follow the rate, held between a walk and a gallop.
    readonly property real steps: Math.max(2, Math.min(10, (llama.rate || 12) / 4))
    interval: 50
    repeat: true
    running: llama.pose === "galloping" && llama.moving
    onTriggered: llama.stride = (llama.stride + 0.05 * steps / 2) % 1
    onRunningChanged: if (!running) llama.stride = 0
  }
  Timer {
    interval: 7000
    repeat: true
    running: llama.pose === "standing" && llama.moving
    onTriggered: earFlick.restart()
  }
  SequentialAnimation {
    id: earFlick
    NumberAnimation { target: llama; property: "ear"; to: 1; duration: 140 }
    NumberAnimation { target: llama; property: "ear"; to: 0; duration: 220 }
  }
  SequentialAnimation on opacity {
    running: llama.pose === "rising" && llama.moving
    loops: Animation.Infinite
    NumberAnimation { to: 0.45; duration: 500; easing.type: Easing.InOutSine }
    NumberAnimation { to: 1; duration: 500; easing.type: Easing.InOutSine }
  }

  onPoseChanged: pencil.requestPaint()
  onStrideChanged: pencil.requestPaint()
  onEarChanged: pencil.requestPaint()
  onUneatenChanged: pencil.requestPaint()
  onToneChanged: pencil.requestPaint()
  onSizeChanged: pencil.requestPaint()

  Canvas {
    id: pencil
    anchors.fill: parent

    onPaint: {
      var c = getContext("2d")
      var u = llama.u
      c.reset()
      c.strokeStyle = llama.tone
      c.fillStyle = llama.tone
      c.lineCap = "round"
      c.lineJoin = "round"
      function line(w, pts) {
        c.lineWidth = w * u
        c.beginPath()
        c.moveTo(pts[0] * u, pts[1] * u)
        for (var i = 2; i < pts.length; i += 2) c.lineTo(pts[i] * u, pts[i + 1] * u)
        c.stroke()
      }
      function dot(x, y, r) { c.beginPath(); c.arc(x * u, y * u, r * u, 0, 2 * Math.PI); c.fill() }

      var pose = llama.pose
      var legs = 1.5, neck = 2.8, body = 5
      if (pose === "lying") {
        line(body, [8, 13.2, 14, 13.2])
        line(legs, [6.5, 16.6, 9.5, 16.6]); line(legs, [12, 16.6, 16, 16.6])
        line(1.4, [6, 12.6, 4.6, 11.6])
        line(neck, [14.5, 12, 16.2, 8.6]); line(neck, [16.2, 8.4, 18.8, 9.4])
        line(1.2, [15.6, 7.6, 14.2, 6.8])
      } else if (pose === "sitting") {
        line(body, [8.5, 13.6, 12, 10])
        line(legs, [6.5, 16.6, 10.5, 16.6])
        line(legs, [12.4, 11.5, 13.2, 17]); line(legs, [13.6, 11.5, 15, 17])
        line(neck, [12.6, 8.6, 13.6, 4.4]); line(neck, [13.6, 4.2, 16.2, 4.8])
        line(1.2, [13.2, 3, 12.8, 1]); line(1.2, [14.4, 3, 14.8, 1])
      } else if (pose === "rising") {
        line(body, [8, 12.4, 14, 10.6])
        line(legs, [6.8, 14.6, 9.6, 16.8]); line(legs, [9.6, 16.8, 7.4, 16.8])
        line(legs, [12.6, 12, 12.6, 17]); line(legs, [14.6, 12, 14.6, 17])
        line(1.4, [6, 12, 4.6, 11])
        line(neck, [14.6, 9.6, 16.6, 4.6]); line(neck, [16.6, 4.4, 19.2, 5])
        line(1.2, [16.2, 3.2, 15.8, 1.2]); line(1.2, [17.4, 3.2, 17.8, 1.2])
      } else {
        // On its feet: standing, grazing or galloping.
        var bob = pose === "galloping" ? Math.sin(llama.stride * 4 * Math.PI) * 0.5 : 0
        var by = 10.5 + bob
        line(body, [8, by, 14, by])
        var hips = [7.2, 9, 12.6, 14.4], phases = [0, 0.5, 0.25, 0.75]
        for (var i = 0; i < 4; i++) {
          var a = pose === "galloping" ? Math.sin(2 * Math.PI * (llama.stride + phases[i])) : 0
          var lift = pose === "galloping" ? Math.max(0, Math.cos(2 * Math.PI * (llama.stride + phases[i]))) * 1.4 : 0
          line(legs, [hips[i], by + 1.5, hips[i] + 2.6 * a, 17 - lift])
        }
        if (pose === "galloping") line(1.4, [6, by - 1, 3.6, by - 1.6])
        else line(1.4, [6, by - 1, 4.6, by - 2.2])
        if (pose === "grazing") {
          // Head lowered to the grass, not into the ground: the muzzle stops
          // above the line the feet stand on.
          // The head stays a head: a thicker stroke lying level at the end of
          // the neck, with both ears, well inside the drawing.
          line(2.2, [14.4, 9, 16.6, 8.4, 19, 11.4]); line(2.8, [19.4, 12.6, 21.6, 13.4])
          line(1.2, [18.6, 10.6, 17.6, 9]); line(1.2, [19.8, 10.8, 20, 9])
          // What is left of the prompt, eaten from the near end.
          var n = Math.ceil(llama.uneaten * 3 - 0.001)
          for (var d = 0; d < n; d++) dot(25 - d * 1.5, 16.4, 0.6)
        } else {
          line(neck, [14.6, by - 1, 16.6, 4.2 + bob]); line(neck, [16.6, 4 + bob, 19.2, 4.6 + bob])
          line(1.2, [16.2, 2.8 + bob, 15.8, 0.8 + bob])
          line(1.2, [17.4, 2.8 + bob, 17.8 + 1.4 * llama.ear, 0.8 + bob + 0.8 * llama.ear])
        }
      }
    }
  }

  // How many servers are up, when there are several: small, over the rump.
  Text {
    visible: llama.servers.length > 1 && llama.up > 0
    x: 0
    y: -1 * llama.u
    text: llama.up
    textFormat: Text.PlainText
    color: llama.tone
    font.family: Style.font.family
    font.pixelSize: (llama.up > 9 ? 6.5 : 8) * llama.u
    font.bold: true
    renderType: Text.NativeRendering
  }
}
