// Runs on the phone for e2e/capture.mjs (D-204). It stays open and answers in a fraction of the
// time of `uiautomator dump`, which starts a new process for each read and then waits a full second
// for the screen to be idle. android-reader.mjs compiles it, sends it and talks to it.
//
// It runs through `app_process` as the adb shell user and reads what that user already may: the
// accessibility tree and the screen. It installs nothing and is gone when adb disconnects.
//
// In, one line each:   snap <id> <most ms to wait for a still picture>
// Out, for each:       <id> tree <bytes> <still|moving>\n<uiautomator's XML>
// and a little later:  <id> png <bytes> <sha1 of the picture below the status bar>\n<PNG>
// or instead:          <id> error <bytes> -\n<why>
//
// The PNG comes second because encoding one takes longer than opening the next screen.
import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.content.res.Resources;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class Reader {
  private static final OutputStream OUT = System.out;

  public static void main(String[] args) throws Exception {
    // Android 17's accessibility client puts a Handler on the main looper, which a program started
    // from a shell does not have. Nothing it posts there has to run.
    Looper.prepareMainLooper();
    HandlerThread thread = new HandlerThread("momentlens-reader");
    thread.start();
    UiAutomation ui = connect(thread.getLooper());
    ExecutorService encoder = Executors.newSingleThreadExecutor();
    send("0", "ready", new byte[0], "-");
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    for (String line = in.readLine(); line != null; line = in.readLine()) {
      String[] words = line.trim().split(" ");
      if (words[0].equals("quit")) break;
      if (!words[0].equals("snap")) continue;
      String id = words[1];
      try {
        snap(ui, encoder, id, Long.parseLong(words[2]));
      } catch (Throwable error) {
        send(id, "error", String.valueOf(error).getBytes(StandardCharsets.UTF_8), "-");
      }
    }
    encoder.shutdown();
    encoder.awaitTermination(20, java.util.concurrent.TimeUnit.SECONDS);
    System.exit(0);
  }

  // UiAutomation's own way in for shell programs, which the `uiautomator` command uses too. Its
  // classes are hidden from apps, so they are reached by name.
  private static UiAutomation connect(Looper looper) throws Exception {
    Class<?> connection = Class.forName("android.app.UiAutomationConnection");
    Constructor<UiAutomation> make =
        UiAutomation.class.getDeclaredConstructor(
            Looper.class, Class.forName("android.app.IUiAutomationConnection"));
    make.setAccessible(true);
    UiAutomation ui =
        make.newInstance(looper, connection.getDeclaredConstructor().newInstance());
    UiAutomation.class.getMethod("connect").invoke(ui);
    // As `uiautomator dump` sets them: every view, with its id.
    AccessibilityServiceInfo info = ui.getServiceInfo();
    info.flags |=
        AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
            | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
    ui.setServiceInfo(info);
    return ui;
  }

  // Android keeps nodes it has read and drops them only when the app reports a change, which can
  // come late. A tree read from that store could be the last screen's, so it is emptied each time.
  // Throws when this Android has none of the three ways, and capture.mjs falls back to the dump.
  private static void forgetNodes(UiAutomation ui) throws Exception {
    try {
      UiAutomation.class.getMethod("clearCache").invoke(ui);
      return;
    } catch (NoSuchMethodException older) {
      // Android 13 and before.
    }
    Class<?> client = Class.forName("android.view.accessibility.AccessibilityInteractionClient");
    int id = (Integer) UiAutomation.class.getMethod("getConnectionId").invoke(ui);
    for (Method method : client.getMethods()) {
      if (!method.getName().equals("clearCache")) continue;
      Object target =
          java.lang.reflect.Modifier.isStatic(method.getModifiers())
              ? null
              : client.getMethod("getInstance").invoke(null);
      if (method.getParameterCount() == 0) {
        method.invoke(target);
        return;
      }
      if (method.getParameterCount() == 1 && method.getParameterTypes()[0] == int.class) {
        method.invoke(target, id);
        return;
      }
    }
    throw new IllegalStateException("this Android has no way to empty the node store");
  }

  private static final class Shot {
    Bitmap bitmap;
    ByteBuffer pixels;
    int skip;

    boolean looksLike(Shot other) {
      if (pixels.capacity() != other.pixels.capacity()) return false;
      ByteBuffer a = pixels.duplicate();
      ByteBuffer b = other.pixels.duplicate();
      a.position(skip);
      b.position(other.skip);
      return a.equals(b);
    }
  }

  private static Shot shoot(UiAutomation ui) {
    Bitmap taken = ui.takeScreenshot();
    if (taken == null) throw new IllegalStateException("the phone gave no screenshot");
    Shot shot = new Shot();
    shot.bitmap =
        taken.getConfig() == Bitmap.Config.ARGB_8888
            ? taken
            : taken.copy(Bitmap.Config.ARGB_8888, false);
    shot.pixels = ByteBuffer.allocate(shot.bitmap.getByteCount());
    shot.bitmap.copyPixelsToBuffer(shot.pixels);
    shot.pixels.rewind();
    // The clock and the notification icons change on their own.
    Resources system = Resources.getSystem();
    int bar = system.getIdentifier("status_bar_height", "dimen", "android");
    int height = bar > 0 ? system.getDimensionPixelSize(bar) : 0;
    shot.skip = shot.bitmap.getRowBytes() * Math.max(height, shot.bitmap.getHeight() / 25);
    return shot;
  }

  private static void snap(UiAutomation ui, ExecutorService encoder, String id, long most)
      throws Exception {
    long end = SystemClock.uptimeMillis() + most;
    Shot last = shoot(ui);
    byte[] tree;
    boolean still;
    while (true) {
      Shot next = shoot(ui);
      still = next.looksLike(last);
      last = next;
      boolean late = SystemClock.uptimeMillis() > end;
      if (!still && !late) continue;
      tree = readTree(ui, last.bitmap.getWidth(), last.bitmap.getHeight());
      // The tree belongs to the picture only if nothing moved while it was read.
      Shot after = shoot(ui);
      still = still && after.looksLike(last);
      if (still || late) break;
      last = after;
    }
    send(id, "tree", tree, still ? "still" : "moving");
    final Shot shot = last;
    encoder.execute(
        () -> {
          try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            shot.pixels.position(shot.skip);
            sha1.update(shot.pixels);
            StringBuilder hash = new StringBuilder();
            for (byte b : sha1.digest()) hash.append(String.format("%02x", b));
            shot.pixels = null;
            ByteArrayOutputStream png = new ByteArrayOutputStream(1 << 20);
            shot.bitmap.compress(Bitmap.CompressFormat.PNG, 100, png);
            shot.bitmap.recycle();
            send(id, "png", png.toByteArray(), hash.toString());
          } catch (Throwable error) {
            try {
              send(id, "error", String.valueOf(error).getBytes(StandardCharsets.UTF_8), "-");
            } catch (IOException gone) {
              System.exit(1);
            }
          }
        });
  }

  private static byte[] readTree(UiAutomation ui, int width, int height) throws Exception {
    forgetNodes(ui);
    AccessibilityNodeInfo root = ui.getRootInActiveWindow();
    for (int i = 0; root == null && i < 40; i++) {
      Thread.sleep(25);
      root = ui.getRootInActiveWindow();
    }
    if (root == null) throw new IllegalStateException("no window is in front");
    StringBuilder xml = new StringBuilder(1 << 15);
    xml.append("<hierarchy>");
    write(root, new Rect(0, 0, width, height), xml);
    return xml.append("</hierarchy>").toString().getBytes(StandardCharsets.UTF_8);
  }

  // The attributes bench/lib/ui.mjs reads, as `uiautomator dump` writes them: only views the user
  // can see, with bounds cut to the screen.
  private static void write(AccessibilityNodeInfo node, Rect screen, StringBuilder xml) {
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    if (!bounds.intersect(screen)) bounds.setEmpty();
    xml.append("<node");
    attribute(xml, "text", node.getText());
    attribute(xml, "resource-id", node.getViewIdResourceName());
    attribute(xml, "content-desc", node.getContentDescription());
    attribute(xml, "clickable", String.valueOf(node.isClickable()));
    attribute(xml, "enabled", String.valueOf(node.isEnabled()));
    attribute(xml, "selected", String.valueOf(node.isSelected()));
    attribute(xml, "bounds", bounds.toShortString());
    xml.append('>');
    for (int i = 0; i < node.getChildCount(); i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      if (child != null && child.isVisibleToUser()) write(child, screen, xml);
    }
    xml.append("</node>");
  }

  private static void attribute(StringBuilder xml, String name, CharSequence value) {
    xml.append(' ').append(name).append("=\"");
    for (int i = 0; value != null && i < value.length(); i++) {
      char c = value.charAt(i);
      if (c == '&') xml.append("&amp;");
      else if (c == '<') xml.append("&lt;");
      else if (c == '>') xml.append("&gt;");
      else if (c == '"') xml.append("&quot;");
      else if (c >= ' ') xml.append(c);
      else xml.append("&#").append((int) c).append(';');
    }
    xml.append('"');
  }

  private static synchronized void send(String id, String kind, byte[] body, String note)
      throws IOException {
    OUT.write((id + " " + kind + " " + body.length + " " + note + "\n").getBytes(StandardCharsets.UTF_8));
    OUT.write(body);
    OUT.flush();
  }
}
