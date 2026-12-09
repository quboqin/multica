// SPDX-License-Identifier: GPL-3.0-or-later
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;

/** Runs against the actual pinned parser and patched semantic getters. */
public final class PlantUMLElementsTest {
    static int passed;
    static byte[] bytes(String value) { return value.getBytes(StandardCharsets.UTF_8); }
    static String uml(String body) { return "@startuml\n" + body + "\n@enduml"; }
    static void check(String name, String source, long count, String... categories) throws Exception {
        var result = PlantUMLElements.analyze(bytes(source));
        if (!result.status().equals("counted") || result.counts().total() != count)
            throw new AssertionError(name + ": " + result.json());
        for (int i = 0; i < categories.length; i += 2)
            if (result.counts().values.get(categories[i]) != Long.parseLong(categories[i + 1]))
                throw new AssertionError(name + ": " + result.json());
        passed++;
        System.out.println("PASS " + name);
    }
    static void status(String name, byte[] source, String expected) throws Exception {
        var result = PlantUMLElements.analyze(source);
        if (!result.status().equals(expected) || result.counts() != null)
            throw new AssertionError(name + ": " + result.json());
        passed++;
        System.out.println("PASS " + name);
    }
    public static void main(String[] args) throws Exception {
        check("sequence implicit aliases and repeated messages", uml("Alice -> Bob: hi\nAlice -> Bob: hi"), 4,
            "nodes", "2", "edges", "2");
        check("same label distinct identities", uml("participant \"same\" as A\nparticipant \"same\" as B\nA -> B"), 3);
        check("sequence branches", uml("participant A\nparticipant B\nalt first\nA -> B\nelse other\nB -> A\nend"), 6,
            "containers", "1", "branches", "1");
        check("empty and nested boxes", uml("box empty\nend box\nbox outer\nbox inner\nparticipant A\nend box\nend box\nA -> A"), 5,
            "containers", "3");
        check("hidden author participants remain semantic", uml("hide unlinked\nparticipant Hidden\nA -> B"), 4);
        check("initial and nested activation", uml("participant A\nactivate A\nA -> A ++\nA -> A ++\ndeactivate A\ndeactivate A\ndeactivate A"), 6,
            "activations", "3");
        check("create and destroy", uml("participant A\ncreate B\nA -> B: created\ndestroy B"), 4,
            "destructions", "1", "nodes", "2");
        check("attached and standalone notes", uml("A -> B\nnote right: attached\nnote over A,B: independent"), 5,
            "notes", "2");
        check("parallel notes", uml("A -> B\nnote over A: first\n/ note over B: second"), 5, "notes", "2");
        check("reference notes", uml("participant A\nref over A: other\nnote right: reference note"), 3,
            "containers", "1", "notes", "1");
        check("delay divider pagination", uml("A -> B\n... pause ...\n== section ==\n|||\nnewpage\nB -> A"), 6,
            "events", "2", "nodes", "2");
        check("class declarations and members", uml("class A {\nfield\nmethod()\n}\nclass B\nA --> B: label\nA --> B"), 4,
            "nodes", "2", "edges", "2");
        check("class attached note has no business edge", uml("class A\nnote right of A: note"), 2,
            "notes", "1", "edges", "0");
        for (String direction : new String[] {"left", "top", "bottom"})
            check("class note " + direction, uml("class A\nnote " + direction + " of A: note"), 2,
                "notes", "1", "edges", "0");
        check("class explicit note relationship is retained", uml("class A\nnote \"note\" as N\nA --> N"), 3,
            "notes", "1", "edges", "1");
        check("relationship note", uml("class A\nclass B\nA --> B\nnote on link: relation note"), 4, "notes", "1");
        check("hidden edge", uml("class A\nclass B\nA -[hidden]-> B"), 3, "edges", "1");
        check("nested empty containers", uml("package Outer {\npackage Empty {\n}\nclass A\n}"), 3,
            "containers", "2");
        check("class self link", uml("class A\nA <--> A: self"), 2);
        check("object model", uml("object A\nobject B\nA -- B"), 3);
        check("component model", uml("[A] --> [B]"), 3);
        check("usecase model", uml("actor A\nusecase U\nA --> U"), 3);
        check("deployment model", uml("node Server {\ncomponent App\n}"), 2, "containers", "1");
        check("state model", uml("state A\nstate B\nA --> B"), 3);
        check("legacy activity note", uml("(*) --> \"work\"\nnote right: activity note\n--> (*)"), 6,
            "notes", "1", "edges", "2");
        for (int messages : new int[] {998, 999}) {
            check("sequence capacity " + (messages + 2), uml("A -> B: message\n".repeat(messages)), messages + 2);
            check("class capacity " + (messages + 2), uml("class A\nclass B\n" + "A -- B: relation\n".repeat(messages)), messages + 2);
        }
        check("macro expansion", uml("!$i = 0\n!while $i < 998\nA -> B: msg\n!$i = $i + 1\n!endwhile"), 1000);
        check("multiple source blocks aggregate", uml("A -> B") + "\n" + uml("class C\nclass D\nC --> D"), 6);
        String exact = "\uFEFF" + uml("张三 -> 李四: 中文").replace("\n", "\r\n");
        check("BOM CRLF Unicode", exact, 3);
        var hashResult = PlantUMLElements.analyze(bytes(exact));
        if (!hashResult.hash().equals(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes(exact)))))
            throw new AssertionError("exact source hash");
        passed++;
        status("syntax error", bytes(uml("not a valid diagram !")), "invalid");
        status("malformed UTF8", new byte[] {(byte) 0xff}, "invalid");
        status("empty input", bytes(""), "invalid");
        status("source byte limit", bytes("x".repeat(2 * 1024 * 1024 + 1)), "invalid");
        status("external file forbidden", bytes(uml("!include /etc/passwd")), "invalid");
        status("valid local include still forbidden", bytes(uml("!include /work/include.puml")), "invalid");
        status("external URL forbidden", bytes(uml("!includeurl https://example.com/diagram")), "invalid");
        status("new activity remains an explicit adapter gap", bytes(uml("start\n:work;\nstop")), "unsupported");
        status("unadapted mindmap never returns zero", bytes("@startmindmap\n* root\n** child\n@endmindmap"), "unsupported");
        status("mixed unsupported never returns partial count", bytes(uml("A -> B") + "\n@startjson\n{\"x\":1}\n@endjson"), "unsupported");
        status("association helpers require provenance adapter", bytes(uml("class A\nclass B\nclass C\nA -- B\n(A, B) .. C")), "unsupported");
        System.out.println("Passed " + passed + " actual parser cases");
    }
}
