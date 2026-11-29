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
//
// Every pose is the same skeleton with other coordinates, so going from one
// to another is a move, not a cut: it gets up, lowers its head, breaks into
// a run. Nothing is animated while nothing happens, and under
// Style.reduceMotion a pose simply replaces the last.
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
  // The theme has no warning colour: a start is told by the pose and a blink.
  property color tone: llama.pose === "sitting" ? Commons.Color.urgent
    : (llama.pose === "galloping" || llama.pose === "grazing") ? Commons.Color.accent
    : llama.pose === "lying" ? Qt.alpha(llama.ink, 0.6)
    : llama.ink
  Behavior on tone { ColorAnimation { duration: Style.duration(260) } }

  width: 26 * llama.u
  height: llama.size

  // The skeleton, in an 18-unit grid: body (2 points), four legs (hip, knee,
  // foot), tail (2), neck (3), head (2), two ears (2 each).
  readonly property var skeletons: ({
    standing: [8, 10.5, 14, 10.5,
               7.2, 12, 7.2, 14.5, 7.2, 17,   9, 12, 9, 14.5, 9, 17,
               12.6, 12, 12.6, 14.5, 12.6, 17,   14.4, 12, 14.4, 14.5, 14.4, 17,
               6, 9.5, 4.6, 8.3,
               14.6, 9.5, 15.6, 6.8, 16.6, 4.2,   16.6, 4, 19.2, 4.6,
               16.2, 2.8, 15.8, 0.8,   17.4, 2.8, 17.8, 0.8],
    lying:    [8, 13.2, 14, 13.2,
               7, 15, 6.5, 16.6, 9.5, 16.6,   8.5, 15, 7.5, 16.6, 9.5, 16.6,
               13, 15, 12, 16.6, 16, 16.6,   14, 15, 13, 16.6, 16, 16.6,
               6, 12.6, 4.6, 11.6,
               14.5, 12, 15.4, 10.2, 16.2, 8.6,   16.2, 8.4, 18.8, 9.4,
               15.6, 7.6, 14.2, 6.8,   16.4, 7.4, 15.2, 6.2],
    rising:   [8, 12.4, 14, 10.6,
               7.2, 14, 9.6, 16.8, 7.4, 16.8,   8.6, 14, 10.4, 16.8, 8.6, 16.8,
               12.6, 12, 12.6, 14.5, 12.6, 17,   14.6, 12, 14.6, 14.5, 14.6, 17,
               6, 12, 4.6, 11,
               14.6, 9.6, 15.6, 7, 16.6, 4.6,   16.6, 4.4, 19.2, 5,
               16.2, 3.2, 15.8, 1.2,   17.4, 3.2, 17.8, 1.2],
    grazing:  [8, 10.5, 14, 10.5,
               7.2, 12, 7.2, 14.5, 7.2, 17,   9, 12, 9, 14.5, 9, 17,
               12.6, 12, 12.6, 14.5, 12.6, 17,   14.4, 12, 14.4, 14.5, 14.4, 17,
               6, 9.5, 4.6, 8.3,
               14.4, 9, 16.6, 8.4, 19, 11.4,   19.4, 12.6, 21.6, 13.4,
               18.6, 10.6, 17.6, 9,   19.8, 10.8, 20, 9],
    sitting:  [8.5, 13.6, 12, 10,
               8, 15, 6.5, 16.6, 10.5, 16.6,   8.6, 15, 7, 16.6, 10.5, 16.6,
               12.4, 11.5, 12.8, 14.2, 13.2, 17,   13.6, 11.5, 14.3, 14.2, 15, 17,
               7, 14.6, 5.4, 15.6,
               12.6, 8.6, 13.1, 6.4, 13.6, 4.4,   13.6, 4.2, 16.2, 4.8,
               13.2, 3, 12.8, 1,   14.4, 3, 14.8, 1]
  })
  function skeletonOf(pose) { return llama.skeletons[pose === "galloping" ? "standing" : pose] }

  // Between two poses: where it was, where it goes, how far along.
  property var poseFrom: llama.skeletonOf(llama.pose)
  property var poseTo: llama.skeletonOf(llama.pose)
  property real along: 1
  function bones() {
    var a = llama.poseFrom, b = llama.poseTo, t = llama.along, out = []
    for (var i = 0; i < b.length; i++) out.push(a[i] + (b[i] - a[i]) * t)
    return out
  }
  NumberAnimation {
    id: poseMove
    target: llama; property: "along"
    from: 0; to: 1
    duration: 320
    easing.type: Easing.InOutQuad
  }
  onPoseChanged: {
    // From wherever it is now, mid-move included.
    llama.poseFrom = llama.bones()
    llama.poseTo = llama.skeletonOf(llama.pose)
    if (llama.moving) poseMove.restart()
    else { poseMove.stop(); llama.along = 1 }
    pencil.requestPaint()
  }

  // How much of a run and of a meal is in the picture, 0..1: the legs wind up
  // and down, the dots fade in and out.
  property real gait: llama.pose === "galloping" ? 1 : 0
  Behavior on gait { NumberAnimation { duration: Style.duration(300) } }
  property real meal: llama.pose === "grazing" ? 1 : 0
  Behavior on meal { NumberAnimation { duration: Style.duration(300) } }

  // Where the legs are in their stride, 0..1, and the ear's tilt.
  property real stride: 0
  property real ear: 0
  Timer {
    // Steps per second follow the rate, held between a walk and a gallop.
    readonly property real steps: Math.max(2, Math.min(10, (llama.rate || 12) / 4))
    interval: 50
    repeat: true
    running: llama.gait > 0 && llama.moving
    onTriggered: llama.stride = (llama.stride + 0.05 * steps / 2) % 1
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
    onRunningChanged: if (!running) llama.opacity = 1
  }

  onAlongChanged: pencil.requestPaint()
  onGaitChanged: pencil.requestPaint()
  onMealChanged: pencil.requestPaint()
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

      var b = llama.bones()
      var g = llama.gait
      // A run lifts the whole animal a little on each step.
      var bob = g * Math.sin(llama.stride * 4 * Math.PI) * 0.5
      function up(pts) { var o = pts.slice(); for (var i = 1; i < o.length; i += 2) o[i] += bob; return o }

      line(5, up(b.slice(0, 4)))
      var phases = [0, 0.5, 0.25, 0.75]
      for (var k = 0; k < 4; k++) {
        var leg = b.slice(4 + k * 6, 10 + k * 6)
        var swing = g * Math.sin(2 * Math.PI * (llama.stride + phases[k]))
        var lift = g * Math.max(0, Math.cos(2 * Math.PI * (llama.stride + phases[k]))) * 1.4
        leg[1] += bob
        leg[2] += 1.3 * swing; leg[3] += bob / 2
        leg[4] += 2.6 * swing; leg[5] -= lift
        line(1.5, leg)
      }
      var tail = up(b.slice(28, 32))
      tail[2] -= g; tail[3] += g * 0.6        // streaming behind at a run
      line(1.4, tail)
      line(2.6, up(b.slice(32, 38)))
      line(2.8, up(b.slice(38, 42)))
      line(1.2, up(b.slice(42, 46)))
      var ear = up(b.slice(46, 50))
      ear[2] += 1.4 * llama.ear; ear[3] += 0.8 * llama.ear
      line(1.2, ear)

      // What is left of the prompt, eaten from the near end.
      if (llama.meal > 0) {
        c.globalAlpha = llama.meal
        var n = Math.ceil(llama.uneaten * 3 - 0.001)
        for (var d = 0; d < n; d++) {
          c.beginPath(); c.arc((25 - d * 1.5) * u, 16.4 * u, 0.6 * u, 0, 2 * Math.PI); c.fill()
        }
        c.globalAlpha = 1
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
