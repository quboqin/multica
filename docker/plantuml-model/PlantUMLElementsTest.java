// SPDX-License-Identifier: GPL-3.0-or-later
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;

/** Runs against the actual pinned parser and patched semantic getters. */
public final class PlantUMLElementsTest {
    static int passed;
    static byte[] bytes(String value) { return value.getBytes(StandardCharsets.UTF_8); }
    static String uml(String body) { return "@startuml\n" + body + "\n@enduml"; }
    static String salt(String body) { return "@startsalt\n" + body + "\n@endsalt"; }
    static String nw(String body) { return "@startnwdiag\n" + body + "\n@endnwdiag"; }
    static void check(String name, String source, long count, String... categories) throws Exception {
        var result = PlantUMLElements.analyze(bytes(source));
        if (!result.status().equals("counted") || result.counts().total() != count) {
            for (var block : new net.sourceforge.plantuml.SourceStringReader(source).getBlocks())
                if (block.getDiagram() instanceof net.sourceforge.plantuml.error.PSystemError error)
                    System.err.println(error.getErrorsUml());
            throw new AssertionError(name + ": " + result.json());
        }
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
    static String wire(String body) { return "@startwire\n" + body + "\n@endwire"; }
    static String packet(String body) { return "@startpacketdiag\n" + body + "\n@endpacketdiag"; }
    static String git(String body) { return "@startgit\n" + body + "\n@endgit"; }
    static String chen(String body) { return "@startchen\n" + body + "\n@endchen"; }
    static String chenEntity(String name, String attributes) { return "entity " + name + " {\n" + attributes + "\n}\n"; }
    static String chenEntities(int count) {
        var result = new StringBuilder();
        for (int i = 0; i < count; i++) result.append(chenEntity("E" + i, ""));
        return result.toString();
    }
    static String chenAttributes(int count) {
        var result = new StringBuilder();
        for (int i = 0; i < count; i++) result.append("a").append(i).append("\n");
        return result.toString();
    }
    static String gitChain(int count, boolean disconnected) {
        var result = new StringBuilder();
        for (int i = 0; i < count; i++) result.append("* c").append(i).append(disconnected ? "\n\n" : "\n");
        return result.toString();
    }
    static String flow(String body) { return "@startflow\n" + body + (body.endsWith("\n") ? "" : "\n") + "@endflow"; }
    static String flowChain(int count) {
        var result = new StringBuilder();
        for (int i = 0; i < count; i++) result.append("A").append(i).append(" \"Activity\"\n");
        return result.toString();
    }
    static String files(String body) { return "@startfiles\n" + body + "\n@endfiles"; }
    static String bpm(String body) { return "@startbpm\n" + body + (body.endsWith("\n") ? "" : "\n") + "@endbpm"; }
    static String regex(String body) { return "@startregex\n" + body + "\n@endregex"; }
    static String ebnf(String body) { return "@startebnf\n" + body + "\n@endebnf"; }

    static void grammarModels(Path fixtures) throws Exception {
        for (String s : new String[]{"abc", "[abc]", "[^a-z]", "(ab)c", "a\\.b"})
            check("regex atom " + s, regex(s), 1, "nodes", "1");
        for (String s : new String[]{"a*", "a+", "a?", "a{1000}", "a{0,2}", "(?<word>abc)", "(?=ab)", "(?<=ab)"})
            check("regex unary " + s, regex(s), 3, "nodes", "1", "containers", "1", "edges", "1");
        for (String s : new String[]{"a|b", "abc[xyz]", "a\\1", "a\\d"})
            check("regex binary " + s, regex(s), 5, "nodes", "2", "containers", "1", "edges", "2");
        for (String s : new String[]{"a|a|a", "(a|b)|c", "a|(a|a)", "^a$"})
            check("regex n-ary " + s, regex(s), 7, "nodes", "3", "containers", "1", "edges", "3");
        check("regex both literal merges", regex("ab(c|d)ef"), 11, "nodes", "4", "containers", "2", "edges", "5");
        check("regex inline comment", regex("a(?#comment)b"), 1, "notes", "0");
        check("regex nested optional", regex("(ab?)?"), 9, "nodes", "2", "containers", "3", "edges", "4");
        status("mixed unsupported grammar", bytes(ebnf("R = a;") + "\n" + regex("a\nb")), "unsupported");
        status("regex extra expressions", bytes(regex("a\nb")), "unsupported");
        status("regex missing operand", bytes(regex("a|")), "invalid");

        check("ebnf empty rule", ebnf("R = ;"), 1, "containers", "1", "nodes", "0", "edges", "0");
        for (String s : new String[]{"\"ab\"", "\"\"", "'xy'", "? special ?", "R"})
            check("ebnf single atom " + s, ebnf("R = " + s + ";"), 3, "nodes", "1", "edges", "1", "containers", "1");
        for (String s : new String[]{"[ a ]", "{a}", "{a}-", "3 * a", "0 * a"})
            check("ebnf unary " + s, ebnf("R = " + s + ";"), 5, "nodes", "1", "containers", "2", "edges", "2");
        for (String s : new String[]{"\"0\" | \"1\"", "a - b", "a, a"})
            check("ebnf binary " + s, ebnf("R = " + s + ";"), 7, "nodes", "2", "containers", "2", "edges", "3");
        check("ebnf repeated references", ebnf("R = a, (a, a);"), 9, "nodes", "3", "edges", "4");
        check("ebnf recursive rules", ebnf("R = S;\nS = R;"), 6, "nodes", "2", "containers", "2", "edges", "2");
        check("ebnf standalone note", ebnf("R = a;\n(* hello *)"), 4, "notes", "1");
        check("ebnf attached notes", ebnf("R = (* above *) a (* below *);"), 5, "notes", "2");
        check("ebnf rule notes", ebnf("(* above *) R (* below *) = a;"), 5, "notes", "2");
        check("ebnf subexpression note", ebnf("R = (* above *) [a];"), 6, "notes", "1");
        check("ebnf count label with note", ebnf("R = (* label *) 3 * a;"), 5, "notes", "0");
        check("ebnf nested choice", ebnf("R = a | (a | a);"), 9, "nodes", "3", "containers", "2", "edges", "4");
        check("ebnf comment on repeat ignored by compiler", ebnf("R = (* ignored *) {a};"), 5, "notes", "0");
        check("ebnf lexical comment", ebnf("R = (*  *) a;"), 3, "notes", "0");
        for (String s : new String[]{"[ a", "a |", "a b", "(a", "a ,", "a )"})
            status("ebnf invalid RHS " + s, bytes(ebnf("R = a;\nS = " + s + ";")), "invalid");
        check("grammar mixed", regex("abc") + "\n" + ebnf("R = ;"), 2, "nodes", "1", "containers", "1");
        status("mixed invalid rule", bytes(regex("abc") + "\n" + ebnf("R = a b;")), "invalid");
        check("regex capacity", Files.readString(fixtures.resolve("regex-1000.puml")), 1000, "nodes", "500", "edges", "499");
        check("regex over capacity", Files.readString(fixtures.resolve("regex-1001.puml")), 1001, "nodes", "500", "edges", "500");
        check("ebnf capacity", Files.readString(fixtures.resolve("ebnf-1000.puml")), 1000, "nodes", "498", "containers", "3");
        check("ebnf over capacity", Files.readString(fixtures.resolve("ebnf-1001.puml")), 1001, "nodes", "499", "containers", "2");
    }

    static void activityRoutes() throws Exception {
        StringBuilder labels = new StringBuilder();
        for (int i = 0; i < 12000; i++) labels.append("label L").append(i).append("\n");
        String chain = "start\n" + labels;
        check("long label chain with bound jump", uml(chain + ":work;\ngoto L0"), 4,
            "nodes", "2", "edges", "2");
        check("parallel jumps share a long suffix", uml(chain
            + ":work;\nif (again) then\ngoto L0\nelse\ngoto L0\nendif"), 7, "nodes", "3", "edges", "4");
        check("long chain to final label", uml(chain + "label last"), 1, "nodes", "1", "edges", "0");
        check("long chain after rebinding", uml(chain + ":first;\nlabel L0\n:second;\ngoto L0"), 6,
            "nodes", "3", "edges", "3");
        status("long cycle of ports only", bytes(uml(chain + "goto L0")), "unsupported");
        status("detached cycle of ports only", bytes(uml("stop\n" + labels + "goto L0")), "unsupported");
        status("cycle invalidates other diagrams", bytes(uml("A -> B") + "\n" + uml(chain + "goto L0")), "unsupported");
        check("jump keeps its earlier binding", uml("start\nlabel L\n:work;\ngoto L\nlabel L"), 4,
            "nodes", "2", "edges", "2");
        check("single lane long chain", uml("|Lane|\n" + chain + ":work;\ngoto L0"), 5,
            "nodes", "2", "edges", "2", "containers", "1");
        String limit = chain + ":work;\n".repeat(499) + "goto L0";
        check("long chain capacity", uml(limit), 1000, "nodes", "500", "edges", "500");
        check("long chain over capacity", uml(limit + "\nnote right: extra"), 1001, "notes", "1");
    }

    public static void main(String[] args) throws Exception {
        grammarModels(Path.of(args[0]));
        activityRoutes();
        String[] laneBodies = {
            "label target\n:work;\ngoto target",
            "if (a) then\nlabel target\n:first;\nelse\n:second;\ngoto target\nendif",
            "if (a) then\nlabel target\n:first;\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\nendif",
            "switch (a)\ncase (a)\nlabel target\n:first;\ncase (b)\n:second;\ngoto target\nendswitch",
            "fork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nend fork",
            "fork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nend merge",
            "split\nlabel target\n:first;\nsplit again\n:second;\ngoto target\nend split",
            "while (again)\nlabel target\n:work;\nendwhile\n:after;\ngoto target",
            "repeat\nlabel target\n:work;\nrepeat while (again)\n:after;\ngoto target",
            "while (again)\nlabel target\nendwhile\n:after;\ngoto target",
            "while (again)\nlabel target\n:work;\nendwhile\nkill\n:after;\ngoto target",
            "group G\nif (a) then\nlabel target\n:first;\nelse\n:second;\ngoto target\nendif\nend group"
        };
        long[] laneCounts = {3, 7, 14, 7, 9, 9, 9, 8, 10, 6, 7, 8};
        for (int i = 0; i < laneBodies.length; i++) {
            check("single lane route " + i, uml("|Lane|\n" + laneBodies[i]), laneCounts[i], "containers", i == 11 ? "2" : "1");
            check("reused lane route " + i, uml("|Lane|\n|Lane|\n" + laneBodies[i]), laneCounts[i]);
            status("multiple lanes route " + i, bytes(uml("|Other|\n|Lane|\n" + laneBodies[i])), "unsupported");
        }
        status("cross lane local goto unknown", bytes(uml("|Lane|\nlabel target\n:work;\n|Other|\n:next;\ngoto target")), "unsupported");
        status("single lane forward unknown", bytes(uml("|Lane|\n:work;\ngoto target\nlabel target\n:next;")), "unsupported");
        status("single lane repeat bare unknown", bytes(uml("|Lane|\nrepeat\nlabel target\nrepeat while (again)\n:after;\ngoto target")), "unsupported");
        status("lane introduced after activity invalid", bytes(uml(":work;\n|Lane|\n:next;")), "invalid");
        for (int capacity : new int[]{1000, 1001}) {
            String source = "|Lane|\nwhile (again)\nlabel target\n" + ":work;\n".repeat(498) + "endwhile\ngoto target";
            if (capacity == 1001) source += "\nnote right: extra";
            check("single lane capacity " + capacity, uml(source), capacity);
        }
        check("activity while publishes body label", uml("while (again)\nlabel target\n:work;\nendwhile\n:after;\ngoto target"), 7, "nodes", "3", "edges", "4");
        check("activity repeat publishes body label", uml("repeat\nlabel target\n:work;\nrepeat while (again)\n:after;\ngoto target"), 9, "nodes", "4", "edges", "5");
        check("activity while bare label target", uml("while (again)\nlabel target\nendwhile\n:after;\ngoto target"), 5);
        check("activity killed while bare label target", uml("while (again)\nlabel target\nendwhile\nkill\n:after;\ngoto target"), 4);
        check("activity while bare enclosing goto", uml("label target\n:before;\nwhile (again)\ngoto target\nendwhile\n:after;"), 6);
        check("activity killed while bare enclosing goto", uml("label target\n:before;\nwhile (again)\ngoto target\nendwhile\nkill\n:after;"), 5);
        for (boolean repeat : new boolean[]{false, true}) {
            String name = repeat ? "repeat" : "while";
            String begin = repeat ? "repeat\n" : "while (again)\n";
            String end = repeat ? "repeat while (again)\n" : "endwhile\n";
            long extra = repeat ? 2 : 0;
            check(name + " repeated target", uml(begin + "label target\n:first;\nlabel target\n:second;\n" + end + ":after;\ngoto target"), 9 + extra);
            check(name + " killed target", uml(begin + "label target\n:work;\n" + end + "kill\n:after;\ngoto target"), 6 + extra);
            check(name + " group target", uml(begin + "group G\nlabel target\n:work;\nend group\n" + end + ":after;\ngoto target"), 8 + extra);
            check(name + " backward target", uml(begin + "label target\n:work;\nbackward :back;\n" + end + ":after;\ngoto target"), 9 + extra);
            check(name + " note target", uml(begin + "label target\n:work;\nnote right: N\n" + end + ":after;\ngoto target"), 8 + extra);
            check(name + " terminal body target", uml(begin + "label target\n:work;\nstop\n" + end + ":after;\ngoto target"), 8 + extra);
            check(name + " body break target", uml(begin + "label target\n:work;\nbreak\n" + end + ":after;\ngoto target"), repeat ? 11 : 7);
            check(name + " killed body break target", uml(begin + "label target\n:work;\nbreak\n" + end + "kill\n:after;\ngoto target"), repeat ? 10 : 6);
            check(name + " final label", uml(begin + ":work;\nlabel target\n" + end + ":after;\ngoto target"), 7 + extra);
            check(name + " enclosing target replaced", uml("label target\n:before;\n" + begin + "label target\n:work;\n" + end + ":after;\ngoto target"), 9 + extra);
            check(name + " nested while target", uml(begin + "while (inner)\nlabel target\n:work;\nendwhile\n" + end + ":after;\ngoto target"), 10 + extra);
            check(name + " nested repeat target", uml(begin + "repeat\nlabel target\n:work;\nrepeat while (inner)\n" + end + ":after;\ngoto target"), 12 + extra);
            for (int capacity : new int[]{1000, 1001}) {
                String body = begin + "label target\n" + ":work;\n".repeat(repeat ? 497 : 498) + "note right: boundary\n" + end + "goto target";
                if (capacity == 1001) body = "group extra\n" + body + "\nend group";
                check(name + " published capacity " + capacity, uml(body), capacity);
            }
            status(name + " forward target unknown", bytes(uml(begin + ":work;\ngoto target\n" + end + "label target\n:after;")), "unsupported");
            status(name + " swimlane target unknown", bytes(uml("|Other|\n|Lane|\n" + begin + "label target\n:work;\n" + end + ":after;\ngoto target")), "unsupported");
        }
        status("repeat bare label unknown", bytes(uml("repeat\nlabel target\nrepeat while (again)\n:after;\ngoto target")), "unsupported");
        status("repeat bare goto unknown", bytes(uml("label target\n:before;\nrepeat\ngoto target\nrepeat while (again)\n:after;")), "unsupported");
        status("repeat bare label shadow does not fallback", bytes(uml("label target\n:before;\nrepeat\nlabel target\nrepeat while (again)\ngoto target")), "unsupported");
        check("activity fork sibling label", uml("fork\nlabel target\n:left;\nfork again\n:right;\ngoto target\nend fork"), 8, "nodes", "4", "edges", "4");
        check("activity fork following final label", uml("fork\n:first;\nfork again\nlabel target\n:second;\nend fork\ngoto target"), 9);
        check("activity fork repeated label", uml("fork\nlabel target\n:first;\nfork again\nlabel target\n:second;\nend fork\ngoto target"), 9);
        check("activity fork empty preceding arm", uml("fork\nfork again\nlabel target\n:second;\nend fork\ngoto target"), 7);
        check("activity fork terminal preceding arm", uml("fork\nstop\nfork again\nlabel target\n:second;\nend fork\ngoto target"), 8);
        check("activity fork terminal following arm", uml("fork\nlabel target\n:first;\nfork again\nstop\nend fork\ngoto target"), 8);
        check("activity fork group", uml("fork\ngroup G\nlabel target\n:first;\nend group\nfork again\n:second;\ngoto target\nend fork"), 9);
        check("activity fork single arm", uml("fork\nlabel target\n:first;\nend fork\ngoto target"), 6);
        check("activity fork three arms", uml("fork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nfork again\n:third;\ngoto target\nend fork"), 11);
        check("activity fork nested conditional", uml("fork\nif (x) then\nlabel target\n:left;\nelse\n:right;\nendif\nfork again\n:second;\ngoto target\nend fork"), 15);
        check("activity fork exit label", uml("fork\n:first;\nlabel target\nfork again\n:second;\ngoto target\nend fork\nstop"), 10);
        check("activity fork capacity 1000", uml("fork\nlabel target\n" + ":work;\n".repeat(497) + "fork again\n:right;\ngoto target\nend fork"), 1000);
        check("activity fork capacity 1001", uml("fork\nlabel target\n" + ":work;\n".repeat(497) + "note right: extra\nfork again\n:right;\ngoto target\nend fork"), 1001);
        status("activity fork forward unknown", bytes(uml("fork\n:first;\ngoto later\nfork again\nlabel later\n:second;\nend fork")), "unsupported");
        status("activity fork lane unknown", bytes(uml("|Other|\n|Lane|\nfork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nend fork")), "unsupported");
        check("activity fork loop target published", uml("label target\n:before;\nfork\nwhile (again)\nlabel target\n:inside;\nendwhile\nfork again\n:second;\nend fork\ngoto target"), 14);
        status("activity fork bare label unknown", bytes(uml("fork\nlabel target\nfork again\n:second;\ngoto target\nend fork")), "unsupported");
        status("activity fork bare goto unknown", bytes(uml("label target\n:before;\nfork\ngoto target\nfork again\n:second;\nend fork")), "unsupported");
        check("activity merge sibling label", uml("fork\nlabel target\n:left;\nfork again\n:right;\ngoto target\nend merge"), 8);
        check("activity merge following final label", uml("fork\n:first;\nfork again\nlabel target\n:second;\nend merge\ngoto target"), 9);
        check("activity merge repeated label", uml("fork\nlabel target\n:first;\nfork again\nlabel target\n:second;\nend merge\ngoto target"), 9);
        check("activity merge empty preceding arm", uml("fork\nfork again\nlabel target\n:second;\nend merge\ngoto target"), 7);
        check("activity merge terminal preceding arm", uml("fork\nstop\nfork again\nlabel target\n:second;\nend merge\ngoto target"), 8);
        check("activity merge terminal following arm", uml("fork\nlabel target\n:first;\nfork again\nstop\nend merge\ngoto target"), 8);
        check("activity merge group", uml("fork\ngroup G\nlabel target\n:first;\nend group\nfork again\n:second;\ngoto target\nend merge"), 9);
        check("activity merge single arm", uml("fork\nlabel target\n:first;\nend merge\ngoto target"), 6);
        check("activity merge three arms", uml("fork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nfork again\n:third;\ngoto target\nend merge"), 11);
        check("activity merge nested conditional", uml("fork\nif (x) then\nlabel target\n:left;\nelse\n:right;\nendif\nfork again\n:second;\ngoto target\nend merge"), 15);
        check("activity merge exit label", uml("fork\n:first;\nlabel target\nfork again\n:second;\ngoto target\nend merge\nstop"), 10);
        check("activity merge capacity 1000", uml("fork\nlabel target\n" + ":work;\n".repeat(497) + "fork again\n:right;\ngoto target\nend merge"), 1000);
        check("activity merge capacity 1001", uml("fork\nlabel target\n" + ":work;\n".repeat(497) + "note right: extra\nfork again\n:right;\ngoto target\nend merge"), 1001);
        status("activity merge forward unknown", bytes(uml("fork\n:first;\ngoto later\nfork again\nlabel later\n:second;\nend merge")), "unsupported");
        status("activity merge lane unknown", bytes(uml("|Other|\n|Lane|\nfork\nlabel target\n:first;\nfork again\n:second;\ngoto target\nend merge")), "unsupported");
        check("activity merge loop target published", uml("label target\n:before;\nfork\nwhile (again)\nlabel target\n:inside;\nendwhile\nfork again\n:second;\nend merge\ngoto target"), 14);
        status("activity merge bare label unknown", bytes(uml("fork\nlabel target\nfork again\n:second;\ngoto target\nend merge")), "unsupported");
        status("activity merge bare goto unknown", bytes(uml("label target\n:before;\nfork\ngoto target\nfork again\n:second;\nend merge")), "unsupported");
        check("activity split sibling label", uml("split\nlabel target\n:left;\nsplit again\n:right;\ngoto target\nend split"), 8);
        check("activity split following final label", uml("split\n:first;\nsplit again\nlabel target\n:second;\nend split\ngoto target"), 9);
        check("activity split repeated label", uml("split\nlabel target\n:first;\nsplit again\nlabel target\n:second;\nend split\ngoto target"), 9);
        check("activity split empty preceding arm", uml("split\nsplit again\nlabel target\n:second;\nend split\ngoto target"), 7);
        check("activity split terminal preceding arm", uml("split\nstop\nsplit again\nlabel target\n:second;\nend split\ngoto target"), 8);
        check("activity split terminal following arm", uml("split\nlabel target\n:first;\nsplit again\nstop\nend split\ngoto target"), 8);
        check("activity split group", uml("split\ngroup G\nlabel target\n:first;\nend group\nsplit again\n:second;\ngoto target\nend split"), 9);
        check("activity split single arm", uml("split\nlabel target\n:first;\nend split\ngoto target"), 6);
        check("activity split three arms", uml("split\nlabel target\n:first;\nsplit again\n:second;\ngoto target\nsplit again\n:third;\ngoto target\nend split"), 11);
        check("activity split nested conditional", uml("split\nif (x) then\nlabel target\n:left;\nelse\n:right;\nendif\nsplit again\n:second;\ngoto target\nend split"), 15);
        check("activity split exit label", uml("split\n:first;\nlabel target\nsplit again\n:second;\ngoto target\nend split\nstop"), 10);
        check("activity split capacity 1000", uml("split\nlabel target\n" + ":work;\n".repeat(497) + "split again\n:right;\ngoto target\nend split"), 1000);
        check("activity split capacity 1001", uml("split\nlabel target\n" + ":work;\n".repeat(497) + "note right: extra\nsplit again\n:right;\ngoto target\nend split"), 1001);
        status("activity split forward unknown", bytes(uml("split\n:first;\ngoto later\nsplit again\nlabel later\n:second;\nend split")), "unsupported");
        status("activity split lane unknown", bytes(uml("|Other|\n|Lane|\nsplit\nlabel target\n:first;\nsplit again\n:second;\ngoto target\nend split")), "unsupported");
        check("activity split loop target published", uml("label target\n:before;\nsplit\nwhile (again)\nlabel target\n:inside;\nendwhile\nsplit again\n:second;\nend split\ngoto target"), 14);
        status("activity split bare label unknown", bytes(uml("split\nlabel target\nsplit again\n:second;\ngoto target\nend split")), "unsupported");
        status("activity split bare goto unknown", bytes(uml("label target\n:before;\nsplit\ngoto target\nsplit again\n:second;\nend split")), "unsupported");
        check("activity switch later case uses first label", uml("switch (test)\ncase (a)\nlabel target\n:left;\ncase (b)\n:right;\ngoto target\nendswitch"), 6, "nodes", "3", "edges", "3");
        check("activity switch third case preceding label", uml("switch (x)\ncase (a)\n:first;\ncase (b)\nlabel target\n:second;\ncase (c)\n:third;\ngoto target\nendswitch"), 11);
        check("activity switch following final label", uml("switch (x)\ncase (a)\n:first;\ncase (b)\nlabel target\n:second;\nendswitch\ngoto target"), 9);
        check("activity switch following repeated label", uml("switch (x)\ncase (a)\nlabel target\n:first;\ncase (b)\nlabel target\n:second;\nendswitch\ngoto target"), 9);
        check("activity switch empty preceding case", uml("switch (x)\ncase (a)\ncase (b)\nlabel target\n:second;\nendswitch\ngoto target"), 7);
        check("activity switch empty following case", uml("switch (x)\ncase (a)\nlabel target\n:first;\ncase (b)\nendswitch\ngoto target"), 7);
        check("activity switch terminal preceding case", uml("switch (x)\ncase (a)\nstop\ncase (b)\nlabel target\n:second;\nendswitch\ngoto target"), 6);
        check("activity switch terminal following case", uml("switch (x)\ncase (a)\nlabel target\n:first;\ncase (b)\nstop\nendswitch\ngoto target"), 6);
        check("activity switch transparent group", uml("switch (x)\ncase (a)\ngroup G\nlabel target\n:first;\nend group\ncase (b)\n:second;\ngoto target\nendswitch"), 7);
        check("activity switch single case publishes", uml("switch (x)\ncase (a)\nlabel target\n:first;\nendswitch\ngoto target"), 4);
        check("activity switch end label reaches following", uml("switch (x)\ncase (a)\n:first;\nlabel target\ncase (b)\n:second;\ngoto target\nendswitch\nstop"), 8);
        check("activity switch capacity 1000 1", uml("switch (x)\ncase (a)\nlabel target\n" + ":work;\n".repeat(498) + "case (b)\n:right;\ngoto target\nendswitch"), 1000);
        check("activity switch capacity 1001 1", uml("switch (x)\ncase (a)\nlabel target\n" + ":work;\n".repeat(498) + "note right: extra\ncase (b)\n:right;\ngoto target\nendswitch"), 1001);
        check("activity switch capacity 1000 75", uml("switch (A very very very very very very very very very very very very long decision)\ncase (a)\nlabel target\n" + ":work;\n".repeat(498) + "case (b)\n:right;\ngoto target\nendswitch"), 1000);
        check("activity switch capacity 1001 75", uml("switch (A very very very very very very very very very very very very long decision)\ncase (a)\nlabel target\n" + ":work;\n".repeat(498) + "note right: extra\ncase (b)\n:right;\ngoto target\nendswitch"), 1001);
        status("activity switch forward stays unknown", bytes(uml("switch (x)\ncase (a)\n:first;\ngoto later\ncase (b)\nlabel later\n:second;\nendswitch")), "unsupported");
        status("activity switch lane stays unknown", bytes(uml("|Other|\n|Lane|\nswitch (x)\ncase (a)\nlabel target\n:first;\ncase (b)\n:second;\ngoto target\nendswitch")), "unsupported");
        check("activity switch loop target published", uml("label target\n:before;\nswitch (x)\ncase (a)\nwhile (again)\nlabel target\n:inside;\nendwhile\ncase (b)\n:second;\nendswitch\ngoto target"), 14);
        status("activity switch bare label stays unknown", bytes(uml("switch (x)\ncase (a)\nlabel target\ncase (b)\n:second;\ngoto target\nendswitch")), "unsupported");
        status("activity switch bare goto stays unknown", bytes(uml("label target\n:before;\nswitch (x)\ncase (a)\ngoto target\ncase (b)\n:second;\nendswitch")), "unsupported");
        check("activity else jumps to prior then label", uml("if (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif"), 6);
        check("activity following goto reaches then label", uml("if (test) then\nlabel target\n:left;\nelse\n:right;\nendif\ngoto target"), 9);
        check("activity following goto reaches else label", uml("if (test) then\n:left;\nelse\nlabel target\n:right;\nendif\ngoto target"), 9);
        check("activity following goto uses latest branch shadow", uml("if (test) then\nlabel target\n:left;\nelse\nlabel target\n:right;\nendif\ngoto target"), 9);
        check("activity exported label through transparent group", uml("if (test) then\ngroup Work\nlabel target\n:left;\nend group\nelse\n:right;\ngoto target\nendif"), 7);
        check("activity then label survives terminal other branch", uml("if (test) then\nlabel target\n:left;\nelse\nstop\nendif\ngoto target"), 6);
        check("activity else label survives terminal first branch", uml("if (test) then\nstop\nelse\nlabel target\n:right;\nendif\ngoto target"), 6);
        check("activity then label survives empty other branch", uml("if (test) then\nlabel target\n:left;\nelse\nendif\ngoto target"), 7);
        check("activity else label survives empty first branch", uml("if (test) then\nelse\nlabel target\n:right;\nendif\ngoto target"), 7);
        check("activity nested binary branch exports known label", uml("if (outer) then\nif (inner) then\nlabel target\n:left;\nelse\n:right;\nendif\nelse\n:other;\nendif\ngoto target"), 16);
        check("activity jump to end label routes to following instruction", uml("if (test) then\n:left;\nlabel target\nelse\n:right;\ngoto target\nendif\nstop"), 8);
        check("activity binary routing capacity 1000", uml("if (test) then\nlabel target\n" + ":work;\n".repeat(498) + "else\n:right;\ngoto target\nendif"), 1000);
        check("activity binary routing capacity 1001", uml("if (test) then\nlabel target\n" + ":work;\n".repeat(498) + "note right: extra\nelse\n:right;\ngoto target\nendif"), 1001);
        status("activity explicit swimlane sibling remains unknown", bytes(uml("|Other|\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif")), "unsupported");
        check("activity multi-branch sibling target resolves", uml("if (a) then\nlabel target\n:left;\nelseif (b) then\n:right;\ngoto target\nelse\n:other;\nendif"), 13);
        status("activity then cannot see forward else label", bytes(uml("if (test) then\n:left;\ngoto target\nelse\nlabel target\n:right;\nendif")), "unsupported");
        check("activity loop target published after binary conditional", uml("label target\n:first;\nif (test) then\nwhile (again)\nlabel target\n:work;\nendwhile\nelse\n:other;\nendif\ngoto target"), 14);
        check("activity if jumps to preceding enclosing label", uml("label target\n:before;\nif (test) then\n:left;\ngoto target\nelse\n:right;\nendif\nstop"), 10);
        check("activity else jumps to preceding enclosing label", uml("label target\n:before;\nif (test) then\n:left;\nelse\n:right;\ngoto target\nendif\nstop"), 10);
        check("activity while jumps to preceding enclosing label", uml("label target\n:before;\nwhile (test)\n:work;\ngoto target\nendwhile\nstop"), 8);
        check("activity repeat jumps to preceding enclosing label", uml("label target\n:before;\nrepeat\n:work;\ngoto target\nrepeat while (test)\nstop"), 10);
        check("activity fork jumps to preceding enclosing label", uml("label target\n:before;\nfork\n:left;\ngoto target\nfork again\n:right;\nend fork\nstop"), 12);
        check("activity split jumps to preceding enclosing label", uml("label target\n:before;\nsplit\n:left;\ngoto target\nsplit again\n:right;\nend split\nstop"), 12);
        check("activity switch jumps to preceding enclosing label", uml("label target\n:before;\nswitch (test)\ncase (a)\n:left;\ngoto target\ncase (b)\n:right;\nendswitch\nstop"), 10);
        check("activity both branches preserve separate enclosing jumps", uml("label target\n:before;\nif (test) then\n:left;\ngoto target\nelse\n:right;\ngoto target\nendif"), 9);
        check("activity inherited immediate jump has no synthetic node", uml("label target\n:before;\nif (test) then\ngoto target\nelse\n:right;\nendif\nstop"), 8);
        check("activity nested loop inherits label from branch", uml("if (test) then\nlabel target\n:before;\nwhile (again)\n:work;\ngoto target\nendwhile\nelse\n:right;\nendif\nstop"), 15);
        check("activity inherited label through group", uml("group Outer\nlabel target\n:before;\nwhile (test)\ngroup Inner\n:work;\ngoto target\nend group\nendwhile\nend group\nstop"), 10);
        check("activity unrelated local label preserves inherited target", uml("label target\n:before;\nwhile (test)\nlabel local\n:work;\ngoto target\nendwhile\nstop"), 8);
        check("activity local shadow takes precedence over inherited target", uml("label target\n:before;\nwhile (test)\nlabel target\n:work;\ngoto target\nendwhile\nstop"), 8);
        check("activity enclosing routing capacity 1000", uml("label target\n" + ":work;\n".repeat(496) + "if (test) then\n:left;\ngoto target\nelse\n:right;\nendif\nstop"), 1000);
        check("activity enclosing routing capacity 1001", uml("label target\n" + ":work;\n".repeat(496) + "if (test) then\n:left;\ngoto target\nelse\n:right;\nendif\nstop\nnote right: note"), 1001);
        check("flow two sequential nodes", flow("A \"One\"\nB \"Two\""), 3, "nodes", "2", "edges", "1");
        check("flow three sequential nodes", flow("A \"One\"\nB \"Two\"\nC \"Three\""), 5);
        check("flow repeated labels distinct", flow("A \"Same\"\nB \"Same\""), 3);
        check("flow repeated IDs still distinct boxes", flow("A \"One\"\nA \"Two\""), 3);
        check("flow ID case preserves identity", flow("A \"One\"\na \"Two\""), 3);
        check("flow empty labels", flow("A \"\"\nB \"\""), 3);
        check("flow label arrow is property", flow("A \"A --> B\""), 1);
        check("flow east", flow("A \"One\"\ne B \"Two\""), 3);
        check("flow west", flow("A \"One\"\nw B \"Two\""), 3);
        check("flow north", flow("A \"One\"\nn B \"Two\""), 3);
        check("flow south", flow("A \"One\"\ns B \"Two\""), 3);
        check("flow first direction does not create root", flow("w A \"One\""), 1);
        check("flow self edge", flow("A \"One\"\nA"), 2, "nodes", "1", "edges", "1");
        check("flow repeated self edges", flow("A \"One\"\nA\nA\nw A"), 4, "edges", "3");
        check("flow reverse relation", flow("A \"One\"\ne B \"Two\"\nw A"), 4);
        check("flow repeated relations", flow("A \"One\"\ne B \"Two\"\nw A\nw A"), 5, "edges", "3");
        check("flow link leaves current tile unchanged", flow("A \"One\"\ne B \"Two\"\nw A\ns C \"Three\""), 6);
        check("flow horizontal nonadjacent backlink", flow("A \"One\"\ne B \"Two\"\ne C \"Three\"\nw A"), 6);
        check("flow occupied position moves coordinates only", flow("A \"One\"\ne B \"Two\"\nw C \"Three\""), 5);
        check("flow comment excluded", flow("A \"One\"\n' comment\nB \"Two\""), 3);
        check("flow macro expanded nodes", flow("!$i = 0\n!while $i < 3\nA \"Same\"\n!$i = $i + 1\n!endwhile"), 5);
        check("flow inactive branch", flow("A \"One\"\n!if 0\nB \"Hidden\"\n!endif"), 1);
        check("flow multiple blocks independent root", flow("A \"Same\"") + "\n" + flow("A \"Same\""), 2);
        check("flow BOM CRLF unicode", "\uFEFF@startflow\r\nA \"中文\"\r\nB \"后续\"\r\n@endflow", 3);
        check("flow chain capacity 1000", flow(flowChain(500) + "A499"), 1000);
        check("flow chain capacity 1001", flow(flowChain(501)), 1001);
        check("flow relation capacity 1000", flow("A \"One\"\n" + "A\n".repeat(999)), 1000);
        check("flow relation capacity 1001", flow("A \"One\"\n" + "A\n".repeat(1000)), 1001);
        status("flow missing target invalid", bytes(flow("A \"One\"\nMissing")), "invalid");
        status("flow forward target invalid", bytes(flow("B\nB \"Later\"")), "invalid");
        status("flow nonadjacent diagonal invalid", bytes(flow("A \"One\"\ne B \"Two\"\ns C \"Three\"\nn A")), "invalid");
        status("flow invalid direction", bytes(flow("q A \"One\"")), "invalid");
        status("flow blank command invalid", bytes("@startflow\nA \"One\"\n\n@endflow"), "invalid");
        status("flow syntax error", bytes(flow("invalid !!!")), "invalid");
        status("flow mixed unknown null", bytes(flow("A \"One\"") + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("flow first root is authored activity", "@startflow\nA \"First\"\n@endflow", 1, "nodes", "1", "edges", "0");
        status("bpm empty source invalid", bytes(bpm("")), "invalid");
        check("bpm event", bpm(":Task;"), 3, "nodes", "2", "edges", "1");
        check("bpm repeated labels", bpm(":Task;\n:Task;"), 5, "nodes", "3", "edges", "2");
        check("bpm empty label", bpm(":;"), 3);
        check("bpm named merge", bpm("join<+>"), 3);
        check("bpm repeated merge identities", bpm("join<+>\njoin<+>"), 5);
        check("bpm self goto", bpm("join<+>\ngoto join"), 4, "nodes", "2", "edges", "2");
        check("bpm repeated goto", bpm("join<+>\ngoto join\ngoto join"), 5, "nodes", "2", "edges", "3");
        check("bpm resume no edge", bpm("join<+>\nresume join\nresume join"), 3);
        check("bpm resume then add", bpm("join<+>\n:Left;\nresume join\n:Right;"), 7);
        check("bpm goto then add", bpm("join<+>\n:Left;\ngoto join\n:Right;"), 8);
        check("bpm duplicate target count independent", bpm("join<+>\njoin<+>\ngoto join\nresume join\n:After;"), 8);
        check("bpm colon merge spelling", bpm("join:<+>"), 3);
        check("bpm unicode identifiers", bpm("合流<+>\n:你好;\ngoto 合流"), 6);
        check("bpm two empty branches", bpm("new branch\nelse\nend branch"), 6, "nodes", "3", "edges", "3");
        check("bpm two authored branches", bpm("new branch\n:Left;\nelse\n:Right;\nend branch"), 10, "nodes", "5", "edges", "5");
        check("bpm third branch", bpm("new branch\n:Left;\nelse\n:Middle;\nelse\n:Right;\nend branch"), 13, "nodes", "6", "edges", "7");
        check("bpm nested branch", bpm("new branch\nnew branch\nelse\nend branch\nelse\nend branch"), 11, "nodes", "5", "edges", "6");
        check("bpm branch continuation", bpm("new branch\nelse\nend branch\n:After;"), 8);
        check("bpm unclosed branch retains parsed nodes", bpm("new branch\n:Left;"), 5);
        check("bpm multiple source blocks", bpm(":Same;") + "\n" + bpm(":Same;"), 6);
        check("bpm BOM CRLF", "\uFEFF" + bpm(":你好;").replace("\n", "\r\n"), 3);
        check("bpm inactive source", bpm("!if 0\n:Hidden;\n!endif\n:Visible;"), 3);
        check("bpm chain 1000", bpm("root<+>\n" + ":Task;\n".repeat(498) + "goto root"), 1000);
        check("files repeated file identity", files("/a\n/a"), 2, "nodes", "2");
        check("files folder reused", files("/dir/a\n/dir/b"), 3, "nodes", "2", "containers", "1", "edges", "0");
        check("files repeated path keeps data identity", files("/dir/a\n/dir/a"), 3);
        check("files empty folder", files("/empty/"), 1, "containers", "1");
        check("files empty folder reused", files("/empty/\n/empty/"), 1);
        check("files same name folder and file distinct", files("/same\n/same/\n/same/a"), 3, "containers", "1", "nodes", "2");
        check("files nested folders", files("/one/two/file\n/one/other/file"), 5, "containers", "3", "nodes", "2", "edges", "0");
        check("files different parent same folder name", files("/a/shared/f\n/b/shared/f"), 6);
        check("files case sensitive folders", files("/Dir/a\n/dir/a"), 4);
        check("files hidden names remain authored", files("/.git/config\n/.env"), 3);
        check("files empty filename is real upstream entry", files("/"), 1, "nodes", "1");
        check("files empty path component is real folder", files("//a"), 2, "containers", "1");
        check("files root note", files("<note>\nHello\nWorld\n</note>"), 1, "notes", "1");
        check("files empty note", files("<note>\n</note>"), 1, "notes", "1");
        check("files sibling note", files("/dir/a\n<note>\nHello\n</note>"), 3, "notes", "1", "edges", "0");
        check("files repeated notes independent", files("/a\n<note>\nSame\n</note>\n<note>\nSame\n</note>"), 3, "notes", "2");
        check("files note after directory at root", files("/a/b/\n<note>\nRoot note\n</note>\n/a/b/f"), 4, "containers", "2", "notes", "1");
        check("files note body is not a file", files("<note>\n/not-a-file\n<note>\n</note>"), 1, "notes", "1");
        check("files unrelated text is ignored upstream", files("caption ignored\n/a\nA --> B"), 1, "edges", "0");
        check("files title and comments", files("title Catalog\n' ignored\n/a"), 1);
        check("files macro expanded entries", files("!$i = 0\n!while $i < 3\n/a\n!$i = $i + 1\n!endwhile"), 3);
        check("files inactive preprocessor branch", files("!if 0\n/hidden\n!endif\n/shown"), 1);
        check("files BOM CRLF unicode", "\uFEFF@startfiles\r\n/目录/文件\r\n@endfiles", 2);
        check("files multiple blocks independent folders", files("/dir/a") + "\n" + files("/dir/a"), 4);
        check("files capacity 1000", files("/same\n".repeat(1000)), 1000);
        check("files capacity 1001", files("/same\n".repeat(1001)), 1001);
        check("files nested capacity 1000", files("/dir/same\n".repeat(999)), 1000);
        check("files nested capacity 1001", files("/dir/same\n".repeat(1000)), 1001);
        status("files mixed unknown retains null", bytes(files("/a") + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("files author file", "@startfiles\n/readme.md\n@endfiles", 1, "nodes", "1", "edges", "0");
        check("bpm chain 1001", bpm(":Task;\n".repeat(500)), 1001);
        check("bpm edges 1000", bpm("root<+>\n" + "goto root\n".repeat(997)), 1000);
        check("bpm edges 1001", bpm("root<+>\n" + "goto root\n".repeat(998)), 1001);
        status("bpm blank command invalid", bytes("@startbpm\n:Task;\n\n@endbpm"), "invalid");
        status("bpm missing goto", bytes(bpm("goto missing")), "invalid");
        status("bpm missing resume", bytes(bpm("resume missing")), "invalid");
        status("bpm forward goto", bytes(bpm("goto future\nfuture<+>")), "invalid");
        status("bpm branch without exit target", bytes(bpm("new branch\n:Only;\nend branch")), "invalid");
        status("bpm unmatched else", bytes(bpm("else")), "invalid");
        status("bpm unmatched end", bytes(bpm("end branch")), "invalid");
        status("bpm syntax error", bytes(bpm("not a command")), "invalid");
        status("bpm mixed unsupported", bytes(bpm(":Task;") + "\n" + uml("start\ngoto future\nlabel future\n:Task;")), "unsupported");
        String chenPair = chenEntity("A", "") + chenEntity("B", "");
        String chenTriple = chenPair + chenEntity("C", "");
        check("chen entity", chen(chenEntity("A", "")), 1, "nodes", "1", "containers", "0");
        check("chen relationship is a node", chen("relationship R {\n}\n"), 1);
        check("chen attribute node and owner relation", chen(chenEntity("A", "name")), 3, "nodes", "2", "edges", "1");
        check("chen composite attributes", chen(chenEntity("A", "name {\nfirst\nlast\n}")), 7, "nodes", "4", "edges", "3", "containers", "0");
        check("chen relationship attributes", chen("relationship R {\nweight\n}"), 3);
        check("chen repeated display labels independent identities", chen(chenEntity("\"Same\" as A", "\"Label\" as a") + chenEntity("\"Same\" as B", "\"Label\" as a")), 6);
        check("chen repeated entity identity", chen(chenEntity("A", "x") + chenEntity("A", "y")), 5);
        check("chen attribute stereotypes are properties", chen(chenEntity("A", "id <<key>>\nvalues <<multi>>\nvalue <<derived>>")), 7);
        check("chen weak entity style is not another node", chen(chenEntity("A <<weak>> #pink", "x #red")), 3);
        check("chen association", chen(chenPair + "A -- B"), 3);
        check("chen repeated association edges", chen(chenPair + "A -- B\nA -- B"), 4, "edges", "2");
        check("chen self relation", chen(chenEntity("A", "") + "A -- A"), 2);
        check("chen cardinality and participation properties", chen(chenPair + "A =N= B\nA -(0, 1)- B #red"), 4);
        check("chen simple inheritance", chen(chenPair + "A ->- B"), 3);
        check("chen reverse inheritance", chen(chenPair + "A -<- B"), 3);
        check("chen disjoint specialization", chen(chenTriple + "A ->- d { B, C }"), 7, "nodes", "4", "edges", "3");
        check("chen overlapping specialization", chen(chenTriple + "A ->- o { B, C }"), 7);
        check("chen union specialization", chen(chenTriple + "A =>= U { B, C } #pink"), 7);
        check("chen repeated subclass retains each relation", chen(chenPair + "A ->- d { B, B }"), 6, "nodes", "3", "edges", "3");
        check("chen multiple specialization constraints", chen(chenTriple + "A ->- d { B, C }\nA ->- o { B, C }"), 11);
        check("chen self specialization retains constraint", chen(chenEntity("A", "") + "A ->- d { A }"), 4, "nodes", "2", "edges", "2");
        check("chen title and direction excluded", chen("title Example\nleft to right direction\n" + chenPair), 2);
        check("chen blocks retain identities", chen(chenEntity("A", "x")) + "\n" + chen(chenEntity("A", "x")), 6);
        check("chen BOM CRLF unicode", "\uFEFF@startchen\r\nentity 用户 {\r\n姓名\r\n}\r\n@endchen", 3);
        check("chen inactive macro excluded", chen(chenEntity("A", "") + "!if 0\n" + chenEntity("Hidden", "") + "!endif"), 1);
        check("chen entity capacity 1000", chen(chenEntities(1000)), 1000);
        check("chen entity capacity 1001", chen(chenEntities(1001)), 1001);
        check("chen attribute capacity 1000", chen(chenEntity("A", chenAttributes(499)) + chenEntity("Separate", "")), 1000);
        check("chen attribute capacity 1001", chen(chenEntity("A", chenAttributes(500))), 1001);
        check("chen relation capacity 1000", chen(chenPair + "A -- B\n".repeat(998)), 1000);
        check("chen relation capacity 1001", chen(chenPair + "A -- B\n".repeat(999)), 1001);
        status("chen duplicate attribute invalid", bytes(chen(chenEntity("A", "x\nx"))), "invalid");
        status("chen orphan attribute invalid", bytes(chen("orphan")), "invalid");
        status("chen missing association endpoint invalid", bytes(chen(chenEntity("A", "") + "A -- Missing")), "invalid");
        status("chen missing subclass invalid", bytes(chen(chenEntity("A", "") + "A ->- d { Missing }")), "invalid");
        status("chen repeated specialization identity invalid", bytes(chen(chenTriple + "A ->- d { B, C }\nA ->- d { B, C }")), "invalid");
        status("chen mixed unknown is not partial count", bytes(chen(chenPair) + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("git single commit", git("* a"), 1, "nodes", "1", "edges", "0");
        check("git parent relation", git("* a\n* b"), 3, "nodes", "2", "edges", "1");
        check("git linear layout compression preserves commits", git(gitChain(8, false)), 15, "nodes", "8", "edges", "7");
        check("git disconnected commits", git("* a\n\n* b"), 2, "edges", "0");
        check("git parent through vertical route", git("* a\n|\n|\n* b"), 3);
        check("git branch and merge", git("* a\n|\\  \n| * b\n|/  \n* c"), 6, "nodes", "3", "edges", "3");
        check("git two paths retain duplicate parent relations", git("* a\n|\\  \n|/  \n* b"), 4, "edges", "2");
        check("git names share model identity", git("* a\n\n* a"), 1);
        check("git repeated name self relation", git("* a\n* a"), 2, "nodes", "1", "edges", "1");
        check("git repeated parent relations", git("* a\n* b\n\n* a\n* b"), 4, "nodes", "2", "edges", "2");
        check("git comments are attributes", git("* a (same)\n* b (same)"), 3, "notes", "0");
        check("git disconnected same comment independent commits", git("* a (same)\n\n* b (same)"), 2);
        check("git multi block identities", git("* a\n* b") + "\n" + git("* a\n* b"), 6);
        check("git BOM CRLF unicode", "\uFEFF@startgit\r\n* 中文 (说明)\r\n* 父\r\n@endgit", 3);
        check("git preprocessor inactive commit", git("* a\n!if 0\n* hidden\n!endif\n* b"), 3);
        check("git disconnected 1000", git(gitChain(1000, true)), 1000);
        check("git disconnected 1001", git(gitChain(1001, true)), 1001);
        check("git compressed chain 1000", git(gitChain(500, false) + "\n* separate"), 1000);
        check("git compressed chain 1001", git(gitChain(501, false)), 1001);
        status("git dangling parent route invalid", bytes(git("* a\n|")), "invalid");
        status("git mixed unknown rejects whole source", bytes(git("* a") + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("packet single field", packet("0: A"), 1, "nodes", "1", "edges", "0");
        check("packet range is one field", packet("0-63: Wide"), 1);
        check("packet repeated labels remain separate", packet("0-7: Same\n8-15: Same"), 2);
        check("packet repeated intervals retain objects", packet("0-7: Same\n0-7: Same"), 2);
        check("packet overlapping intervals retain objects", packet("0-7: A\n4-11: B"), 2);
        check("packet position gaps are not filler fields", packet("0-3: A\n20-23: B"), 2);
        check("packet auto-positioned fields", packet("* A\n* B [len=8]\n* C"), 3);
        check("packet explicit then auto position", packet("10-17: A\n* B [len=24]"), 2);
        check("packet row split adds no semantic fields", packet("colwidth=8\n0-63: Wide\n64-70: Tail"), 2);
        check("packet frame width is not a container", packet("colwidth=32\n0-63: Wide"), 1, "containers", "0");
        check("packet scale and direction are properties", packet("scale_interval=2\nscale_direction=rtl\n0-15: A"), 1);
        check("packet height rotation are properties", packet("same_height=true\nnode_height=40\n0-7: A [height=2,rotate=90]\n8-15: B"), 2);
        check("packet label arrows are not edges", packet("0-7: A -> B"), 1, "edges", "0");
        check("packet multiline label is one field", packet("0-7: A\\nB"), 1);
        check("packet explicit wrapper is not author container", packet("packetdiag {\n0-7: A\n}"), 1, "containers", "0");
        check("packet title and comment excluded", packet("title Header\n' comment\n0-7: A"), 1);
        check("packet macro fields", packet("!$i = 0\n!while $i < 3\n* Same\n!$i = $i + 1\n!endwhile"), 3);
        check("packet inactive macro excluded", packet("* A\n!if 0\n* Hidden\n!endif"), 1);
        check("packet blocks have independent identities", packet("0-7: Same") + "\n" + packet("0-7: Same"), 2);
        check("packet BOM CRLF unicode", "\uFEFF@startpacketdiag\r\n0-7: 中文\r\n8-15: 字段\r\n@endpacketdiag", 2);
        check("packet auto capacity 1000", packet("* Same\n".repeat(1000)), 1000);
        check("packet auto capacity 1001", packet("* Same\n".repeat(1001)), 1001);
        check("packet repeated range capacity 1000", packet("0-31: Same\n".repeat(1000)), 1000);
        check("packet repeated range capacity 1001", packet("0-31: Same\n".repeat(1001)), 1001);
        status("packet invalid directive", bytes(packet("not-a-field")), "invalid");
        status("packet mixed unknown not partial count", bytes(packet("0-7: A") + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");

        check("wire component", wire("* A"), 1, "nodes", "1", "containers", "0");
        check("wire nested components", wire("* A\n    * B\n        * C"), 3, "nodes", "1", "containers", "2", "edges", "0");
        check("wire names scoped by parent", wire("* A\n    * Child\n* B\n    * Child\nA.Child -> B.Child"), 5, "nodes", "2", "containers", "2", "edges", "1");
        check("wire repeated relations retain identity", wire("* A\n* B\nA -> B\nA -> B"), 4, "edges", "2");
        check("wire bidirectional relation is one", wire("* A\n* B\nA <-> B"), 3, "edges", "1");
        check("wire self relation", wire("* A\nA -> A"), 2, "edges", "1");
        check("wire both orientations", wire("* A\n* B\nA -> B\nA --> B"), 4, "edges", "2");
        check("wire coordinates color and link label", wire("* A [120x60] #red\n* B\nA(50%,50%) -> B #blue : label A -> B"), 3);
        check("wire cursor movement excluded", wire("goto(20,30)\n* A\nmove(-5,10)\n---\n* B"), 2);
        check("wire nested cursor movement excluded", wire("* A\n    goto(20,30)\n    * B\n    move(1,2)\n    ---\n    * C"), 3, "nodes", "2", "containers", "1");
        check("wire root text is independent note", wire("print(\"hello\")"), 1, "notes", "1", "nodes", "0");
        check("wire repeated text is independent", wire("print(\"same\")\nprint(\"same\")"), 2, "notes", "2");
        check("wire multiline text is one note", wire("print(\"one\\ntwo -> three\")"), 1, "notes", "1");
        check("wire nested text does not replace component", wire("* A\n    print(\"inside\")"), 2, "nodes", "1", "notes", "1");
        check("wire spot is authored point", wire("* A\nspot A"), 2, "nodes", "2");
        check("wire repeated spots are independent", wire("* A\nspot A\nspot A(50%,50%) #blue"), 3, "nodes", "3");
        check("wire nested spot", wire("* A\n    * B\nspot A.B"), 3, "nodes", "2", "containers", "1");
        check("wire title and comment excluded", wire("title Example\n' comment\n* A"), 1);
        check("wire macro expansion", wire("* A\n* B\n!$i = 0\n!while $i < 3\nA -> B\n!$i = $i + 1\n!endwhile"), 5);
        check("wire inactive macro excluded", wire("* A\n!if 0\n* Hidden\n!endif"), 1);
        check("wire multiple blocks independent", wire("* A") + "\n" + wire("* A"), 2);
        check("wire BOM CRLF Unicode note", "\uFEFF@startwire\r\n* A\r\nprint(\"中文\")\r\n@endwire", 2);
        check("wire relation capacity 1000", wire("* A\n* B\n" + "A -> B\n".repeat(998)), 1000);
        check("wire relation capacity 1001", wire("* A\n* B\n" + "A -> B\n".repeat(999)), 1001);
        check("wire point capacity 1000", wire("* A\n" + "spot A\n".repeat(999)), 1000);
        check("wire point capacity 1001", wire("* A\n" + "spot A\n".repeat(1000)), 1001);
        status("wire duplicate component invalid", bytes(wire("* A\n* A")), "invalid");
        status("wire missing endpoint invalid", bytes(wire("* A\nA -> B")), "invalid");
        status("wire missing spot target invalid", bytes(wire("* A\nspot Missing")), "invalid");
        status("wire mixed unknown cannot return partial count", bytes(wire("* A") + "\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");

        check("board one author card", "@startboard\nRoot\n@endboard", 1, "nodes", "1", "edges", "0", "containers", "0");
        check("board nested cards are not author edges", "@startboard\nRoot\n+Child\n++Deep\n@endboard", 3, "nodes", "3", "edges", "0", "containers", "0");
        check("board repeated labels retain identity", "@startboard\nSame\n+Same\n+Same\nSame\n+Same\n@endboard", 5, "nodes", "5", "edges", "0", "containers", "0");
        check("board separate root cards", "@startboard\nOne\nTwo\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board skipped stages do not create filler cards", "@startboard\nRoot\n++++Deep\n++Sibling\n@endboard", 3, "nodes", "3", "edges", "0", "containers", "0");
        check("board return to prior stage", "@startboard\nRoot\n+One\n++Child\n+Two\n++Child\n@endboard", 5, "nodes", "5", "edges", "0", "containers", "0");
        check("board high stage then independent root", "@startboard\nRoot\n++++Deep\nOther\n+Child\n@endboard", 4, "nodes", "4", "edges", "0", "containers", "0");
        check("board label arrow is not a relationship", "@startboard\nRoot A --> B\n+Child A --> B\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board unicode labels", "@startboard\n计划\n+开发\n++测试\n@endboard", 3, "nodes", "3", "edges", "0", "containers", "0");
        check("board card formatting remains a property", "@startboard\n**Root**\n+//Child//\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board text separator is an authored card", "@startboard\nRoot\n+---\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board comment excluded", "@startboard\nRoot\n' comment\n+Child\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board title is metadata", "@startboard\ntitle Roadmap\nRoot\n+Child\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board macro expanded cards", "@startboard\n!$i = 0\nRoot\n!while $i < 3\n+Child\n!$i = $i + 1\n!endwhile\n@endboard", 4, "nodes", "4", "edges", "0", "containers", "0");
        check("board inactive macro branch excluded", "@startboard\nRoot\n!if 0\n+Hidden\n!endif\n+Shown\n@endboard", 2, "nodes", "2", "edges", "0", "containers", "0");
        check("board multiple blocks retain independent cards", "@startboard\nSame\n@endboard\n@startboard\nSame\n@endboard", 2);
        check("board BOM CRLF", "\uFEFF@startboard\r\nRoot\r\n+Child\r\n@endboard", 2);
        check("board roots capacity 1000", "@startboard\n" + "Same\n".repeat(1000) + "@endboard", 1000);
        check("board roots capacity 1001", "@startboard\n" + "Same\n".repeat(1001) + "@endboard", 1001);
        check("board child capacity 1000", "@startboard\nRoot\n" + "+Same\n".repeat(999) + "@endboard", 1000);
        check("board child capacity 1001", "@startboard\nRoot\n" + "+Same\n".repeat(1000) + "@endboard", 1001);
        status("board orphan stage is invalid", bytes("@startboard\n+Orphan\n@endboard"), "invalid");
        status("board mixed unsupported cannot return partial count", bytes("@startboard\nRoot\n@endboard\n" + uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("salt tree explicit empty container", salt("{T\n}"), 1, "containers", "1");
        check("salt tree root and child", salt("{T\nRoot\n+Child\n}"), 4, "nodes", "2", "edges", "1", "containers", "1");
        check("salt tree repeated labels preserve identities", salt("{T\nSame\n+Same\n+Same\n}"), 6);
        check("salt tree multiple roots have no invented parent", salt("{T\nOne\nTwo\n+Child\n}"), 5, "edges", "1");
        check("salt tree skipped level is one relation", salt("{T\nRoot\n+++Deep\n}"), 4, "edges", "1");
        check("salt tree unparented deep entries", salt("{T\n+++First\n++Second\n+Third\n}"), 4, "edges", "0");
        check("salt tree return to root resets nearest parent", salt("{T\nRoot\n+++Deep\nOther\n++++Last\n}"), 7, "edges", "2");
        check("salt tree empty label still authors tree item", salt("{T\nRoot\n+\n}"), 4);
        check("salt tree hidden label retains item and relationship", salt("{T\n.\n+.\n}"), 4);
        check("salt tree first cell is label not widget syntax", salt("{T\n[Button]\n+() radio\n}"), 4);
        check("salt tree text columns are item properties", salt("{T\nRoot | description | value\n+Child | description\n}"), 4);
        check("salt tree independent widget columns", salt("{T\nRoot | [Action] | [X] toggle\n+Child | ^choice^\n}"), 7, "nodes", "5");
        check("salt tree nested grid retains its widgets", salt("{T\nRoot | { [A] | [B] }\n+Child | detail\n}"), 7, "containers", "2", "nodes", "4", "edges", "1");
        check("salt tree nested menu and tabs", salt("{T\nRoot | {* File | Edit }\n+Child | {/ A | B }\n}"), 10, "containers", "3");
        check("salt tree table rules are decoration", salt("{T#\nRoot | text\n+Child | text\n}"), 4);
        check("salt tree dictionary image placements", salt("{T\nRoot | <<icon\nXX\n>>\n+Child | <<icon>>\n}"), 6);
        check("salt nested trees retain separate roots", salt("{T\nRoot | {T\nInner\n+Child\n}\n+Outer\n}"), 8, "edges", "2", "containers", "2");
        check("salt tree merged spacer not an extra item", salt("{T\nRoot | .\n+Child | ----\n}"), 4);
        check("salt tree roots exact thousand", salt("{T\n" + "Root\n".repeat(999) + "}"), 1000);
        check("salt tree roots thousand and one", salt("{T\n" + "Root\n".repeat(1000) + "}"), 1001);
        check("salt tree relations exact thousand", salt("{T\nRoot\n" + "+Child\n".repeat(499) + "}"), 1000, "edges", "499");
        check("salt tree relations thousand and one", salt("{T\nRoot | [Action]\n" + "+Child\n".repeat(499) + "}"), 1001);
        check("salt menu author container and entries", salt("{ {* File | Edit } }"), 4, "containers", "2", "nodes", "2", "edges", "0");
        check("salt empty menu remains explicit", salt("{ {* } }"), 2);
        check("salt duplicate menu labels keep identity", salt("{ {* File | File } }"), 4);
        check("salt popup wrapper is automatic", salt("{ {* File | Edit\nFile | Open | Close\n} }"), 6, "containers", "2", "nodes", "4");
        check("salt popup separators excluded", salt("{ {* File\nFile | Open | - | Close\n} }"), 5);
        check("salt repeated popup entries remain distinct", salt("{ {* File\nFile | Open | Open\nFile | Open\n} }"), 6);
        check("salt duplicate parent label targets first identity", salt("{ {* File | File\nFile | Open\n} }"), 5);
        check("salt two popups remain independent", salt("{ {* File | Edit\nFile | Same\nEdit | Same\n} }"), 6);
        check("salt top menu hyphen is a label", salt("{ {* - | File } }"), 4);
        status("salt absent popup parent invalid", bytes(salt("{ {* File\nMissing | Open\n} }")), "invalid");
        check("salt tabs author container and entries", salt("{ {/ First | Second } }"), 4, "containers", "2", "nodes", "2");
        check("salt empty tabs remain explicit", salt("{ {/ } }"), 2);
        check("salt repeated tabs are distinct", salt("{ {/ Same | Same } }"), 4);
        check("salt vertical tabs do not add elements", salt("{ {/ First\nSecond\n} }"), 4);
        check("salt tab hidden dot is spacer", salt("{ {/ First | . } }"), 3);
        check("salt nested menu and tabs", salt("{ {* File | Edit } | {/ A | B } }"), 7);
        check("salt overwritten menu drops old entries", salt("{ N= | {* File | Edit }\nN= | {/ A } }"), 3);
        check("salt menu exact thousand", salt("{ {* " + "Item | ".repeat(997) + "Last } }"), 1000);
        check("salt menu thousand and one", salt("{ {* " + "Item | ".repeat(998) + "Last } }"), 1001);
        check("salt popup exact thousand", salt("{ {* File\nFile | " + "Item | ".repeat(996) + "Last\n} }"), 1000);
        check("salt popup thousand and one", salt("{ {* File\nFile | " + "Item | ".repeat(997) + "Last\n} }"), 1001);
        check("salt tabs exact thousand", salt("{ {/ " + "Item | ".repeat(997) + "Last } }"), 1000);
        check("salt tabs thousand and one", salt("{ {/ " + "Item | ".repeat(998) + "Last } }"), 1001);
        check("salt empty explicit group", salt("{}"), 1, "containers", "1");
        check("salt escaped delimiters remain one widget", salt("{ a\\|b\\{c\\} }"), 2);
        check("salt author grid and text", salt("{Hello}"), 2, "nodes", "1", "containers", "1");
        check("salt duplicate labels are different widgets", salt("{ Same | Same }"), 3);
        check("salt widgets keep labels as properties", salt("{ [OK] | \"field\" | [X] check | [ ] off | (X) radio | () off | ^choose^ }"), 8, "nodes", "7");
        check("salt nested explicit containers", salt("{ { [One] | [Two] } | Label }"), 5, "containers", "2", "nodes", "3");
        check("salt merge marker is not a widget", salt("{ [Wide] | * }"), 2);
        check("salt hidden dot is a spacer", salt("{ . | [Visible] }"), 2);
        check("salt decorative separators are not business edges", salt("{ [One]\n----\n[Two] }"), 3, "edges", "0");
        check("salt table border is a container property", salt("{# A | B }"), 3);
        check("salt titled frame does not add a label node", salt("{^ \"Title\"\n [One] }"), 2);
        check("salt scroller is one author container", salt("{S [One] | [Two] }"), 3);
        check("salt horizontal scroller decorations excluded", salt("{S- [One] }"), 2);
        check("salt vertical scroller decorations excluded", salt("{SI [One] }"), 2);
        check("salt border empty slots are not widgets", salt("{ N= | [North]\n C= | [Center] }"), 3);
        check("salt overwritten border slot keeps final widget", salt("{ N= | [Old]\n N= | [New] }"), 2);
        check("salt border nested group", salt("{ N= | { [A] | [B] }\n C= | [C] }"), 5);
        check("salt bitmap is one authored object", salt("{ <<\n XX\n XX\n >> }"), 2);
        check("salt dictionary placements are independent objects", salt("{ <<icon\n XX\n XX\n >> | <<icon>> | <<icon>> }"), 4);
        check("salt same bitmap content is not shared identity", salt("{ <<\n XX\n >> | <<\n XX\n >> }"), 3);
        check("salt separate blocks retain author roots", salt("{Same}") + "\n" + salt("{Same}"), 4);
        check("salt BOM CRLF exact hash", "\uFEFF@startsalt\r\n{ 中文 }\r\n@endsalt", 2);
        check("salt macro selected widgets", salt("{\n!if 1\n[Yes]\n!else\n[No] | [No]\n!endif\n}"), 2);
        check("salt exact thousand", salt("{\n" + "[Button]\n".repeat(999) + "}"), 1000);
        check("salt thousand and one", salt("{\n" + "[Button]\n".repeat(1000) + "}"), 1001);
        status("salt unfinished group is invalid", bytes(salt("{ [Button]")), "invalid");
        status("salt missing dictionary entry is invalid", bytes(salt("{ <<missing>> }")), "invalid");
        check("salt tree BOM CRLF", "\uFEFF@startsalt\r\n{T\r\n根\r\n+子\r\n}\r\n@endsalt", 4);
        check("network standalone server excludes automatic hidden bus", nw("nwdiag {\n A;\n}"), 1, "nodes", "1", "edges", "0");
        check("network empty author bus", nw("nwdiag {\n network N {\n }\n}"), 1, "nodes", "1");
        check("network author attachment", nw("nwdiag {\n network N {\n A;\n }\n}"), 3, "nodes", "2", "edges", "1");
        check("network property update reuses server and attachment", nw("nwdiag {\n network N {\n A [address=\"1\"];\n A [address=\"2\", description=\"same\"];\n }\n}"), 3);
        check("network same label keeps server identities", nw("nwdiag {\n network N {\n A [description=\"same\"];\n B [description=\"same\"];\n }\n}"), 5);
        check("network shared server separate attachments", nw("nwdiag {\n network N {\n A;\n }\n network M {\n A;\n }\n}"), 5, "nodes", "3", "edges", "2");
        check("network repeated bus name keeps model identities", nw("nwdiag {\n network N {\n A;\n }\n network N {\n A;\n }\n}"), 5);
        check("network empty group survives", nw("nwdiag {\n group G {\n }\n}"), 1, "containers", "1", "nodes", "0");
        check("network group membership does not invent a connection", nw("nwdiag {\n group G {\n A;\n B;\n }\n}"), 3, "containers", "1", "edges", "0");
        check("network nested group retains bus attachments", nw("nwdiag {\n network N {\n group G {\n A;\n B;\n }\n }\n}"), 6, "containers", "1", "edges", "2");
        check("network standalone before bus excludes hidden topology", nw("nwdiag {\n A;\n network N {\n B;\n }\n}"), 4, "nodes", "3", "edges", "1");
        check("network standalone after bus excludes automatic connection", nw("nwdiag {\n network N {\n B;\n }\n A;\n}"), 4, "edges", "1");
        check("network address style are properties", nw("nwdiag {\n network N {\n address=\"10/24\";\n color=\"red\";\n A [address=\"1,2\"];\n }\n}"), 3);
        check("network separate blocks preserve identities", nw("nwdiag {\n A;\n}") + "\n" + nw("nwdiag {\n A;\n}"), 2);
        check("network first direct link creates author bus and server", nw("nwdiag {\n A -- B;\n}"), 3, "nodes", "2", "edges", "1");
        check("network direct chain excludes generated buses", nw("nwdiag {\n A -- B;\n B -- C;\n}"), 5, "nodes", "3", "edges", "2");
        check("network repeated direct link updates same topology", nw("nwdiag {\n A -- B;\n B -- C;\n B -- C;\n}"), 5);
        check("network shared generated bus retains distinct pairs", nw("nwdiag {\n A -- B;\n B -- C;\n B -- D;\n}"), 7, "nodes", "4", "edges", "3");
        check("network existing standalone direct pair", nw("nwdiag {\n A;\n A -- B;\n}"), 3);
        check("network author attachment and direct pair", nw("nwdiag {\n network N {\n A;\n }\n A -- B;\n}"), 5);
        check("network existing endpoints retain author attachments", nw("nwdiag {\n network N {\n A;\n B;\n }\n A -- B;\n}"), 6, "nodes", "3", "edges", "3");
        check("network reversed pair on same topology is one relation", nw("nwdiag {\n network N {\n A;\n B;\n }\n A -- B;\n B -- A;\n}"), 6);
        check("network separately allocated topology retains repeated relation", nw("nwdiag {\n network N {\n A;\n }\n network M {\n B;\n }\n A -- B;\n A -- B;\n}"), 8, "nodes", "4", "edges", "4");
        check("network self relation is not two bus legs", nw("nwdiag {\n network N {\n A;\n }\n A -- A;\n}"), 4, "nodes", "2", "edges", "2");
        check("network first identical names retain different model types", nw("nwdiag {\n A -- A;\n}"), 3);
        check("network later declared bus keeps direct relation", nw("nwdiag {\n A;\n A -- B;\n network N {\n B;\n }\n}"), 5);
        check("network direct pair properties do not add elements", nw("nwdiag {\n A [address=\"1\"];\n A -- B;\n B [address=\"2\", description=\"same\"];\n A -- B;\n}"), 3);
        check("network groups remain containers around direct pairs", nw("nwdiag {\n group G {\n A;\n B;\n }\n A -- B;\n}"), 4, "containers", "1");
        check("network separate direct diagrams keep identities", nw("nwdiag {\n A -- B;\n}") + "\n" + nw("nwdiag {\n A -- B;\n}"), 6);
        status("network unknown left endpoint after existing bus is invalid", bytes(nw("nwdiag {\n network N {\n A;\n }\n Missing -- B;\n}")), "invalid");
        StringBuilder directBoundary = new StringBuilder("nwdiag {\n A;\n");
        for (int i = 0; i < 499; i++) directBoundary.append("A -- S").append(i).append(";\n");
        check("network direct relations capacity 1000", nw(directBoundary + "standalone;\n}"), 1000, "nodes", "501", "edges", "499");
        check("network direct relations capacity 1001", nw(directBoundary + "standalone;\nextra;\n}"), 1001);
        StringBuilder networkBoundary = new StringBuilder("nwdiag {\n");
        for (int i = 0; i < 1000; i++) networkBoundary.append("S").append(i).append(";\n");
        check("network 1000 author servers", nw(networkBoundary + "}"), 1000, "nodes", "1000", "edges", "0");
        check("network 1001 author servers", nw(networkBoundary + "extra;\n}"), 1001);
        StringBuilder networkAttachments = new StringBuilder("nwdiag {\n network N {\n");
        for (int i = 0; i < 499; i++) networkAttachments.append("S").append(i).append(";\n");
        check("network 1000 objects with author attachments", nw(networkAttachments + "}\nstandalone;\n}"), 1000, "nodes", "501", "edges", "499");
        check("network 1001 objects with author attachments", nw(networkAttachments + "}\nstandalone;\nextra;\n}"), 1001);
        check("network BOM CRLF exact model", "\uFEFF@startnwdiag\r\nnwdiag {\r\n A;\r\n}\r\n@endnwdiag", 1);
        check("network preprocessor selected objects", nw("nwdiag {\n!if 1\n A;\n!else\n B;\n C;\n!endif\n}"), 1);
        status("network invalid nested network", bytes(nw("nwdiag {\n network N {\n network M {\n }\n }\n}")), "invalid");
        status("network mixed unadapted diagram never returns partial count", bytes(nw("nwdiag {\n A -- B;\n}") + "\n@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml"), "unsupported");
        check("gantt same task update is not another node", "@startgantt\n[A] lasts 1 day\n[A] lasts 2 days\n[A] is colored in red\n@endgantt", 1, "nodes", "1");
        check("gantt same display different aliases", "@startgantt\n[same] as [A] lasts 1 day\n[same] as [B] lasts 1 day\n@endgantt", 2);
        check("gantt explicit dependency", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n[A] -> [B]\n@endgantt", 3, "edges", "1");
        check("gantt duplicate dependency identities", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n[A] -> [B]\n[A] -> [B]\n@endgantt", 4, "edges", "2");
        check("gantt implicit then dependency", "@startgantt\n[A] lasts 1 day\nthen [B] lasts 1 day\n@endgantt", 3, "edges", "1");
        check("gantt relative start dependency", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n[B] starts at [A]'s end\n@endgantt", 3);
        check("gantt milestone relation", "@startgantt\n[A] lasts 1 day\n[Ready] happens at [A]'s end\n@endgantt", 3);
        check("gantt milestone dependency replaced", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n[Ready] happens at [A]'s end\n[Ready] happens at [B]'s end\n@endgantt", 4, "edges", "1");
        check("gantt milestone absolute date replaces relation", "@startgantt\nProject starts 2026-01-01\n[A] lasts 1 day\n[Ready] happens at [A]'s end\n[Ready] happens 2026-01-03\n@endgantt", 2, "edges", "0");
        check("gantt calendar is properties", "@startgantt\nProject starts 2026-01-01\nsaturday are closed\nsunday are closed\n[A] lasts 5 days\n[A] is 50% completed\ntoday is 2026-01-03\n@endgantt", 1);
        check("gantt same row is layout not dependency", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n[B] displays on same row as [A]\n@endgantt", 2, "edges", "0");
        check("gantt empty author group", "@startgantt\n[A] lasts 1 day\ngroup [empty]\nend group\n@endgantt", 2, "containers", "1");
        check("gantt nested author groups", "@startgantt\ngroup [outer]\ngroup [inner]\n[A] lasts 1 day\nend group\nend group\n@endgantt", 3, "nodes", "1", "containers", "2", "edges", "0");
        check("gantt separator is author event", "@startgantt\n[A] lasts 1 day\n-- phase --\n[B] lasts 1 day\n@endgantt", 3, "events", "1");
        check("gantt same separator labels distinct identities", "@startgantt\n-- phase --\n-- phase --\n[A] lasts 1 day\n@endgantt", 3, "events", "2");
        check("gantt resource assignment", "@startgantt\n[A] on {Bob} lasts 1 day\n@endgantt", 3, "nodes", "2", "edges", "1");
        check("gantt resource assignment update", "@startgantt\n[A] on {Bob} lasts 1 day\n[A] on {Bob:50%} lasts 1 day\n@endgantt", 3, "nodes", "2", "edges", "1");
        check("gantt shared resource distinct assignments", "@startgantt\n[A] on {Bob} lasts 1 day\n[B] on {Bob} lasts 1 day\n@endgantt", 5, "nodes", "3", "edges", "2");
        check("gantt two resources assigned to one task", "@startgantt\n[A] on {Bob} {Alice} lasts 1 day\n@endgantt", 5, "nodes", "3", "edges", "2");
        check("gantt note attachment not another edge", "@startgantt\n[A] lasts 1 day\nnote bottom\nhello\nend note\n@endgantt", 2, "notes", "1", "edges", "0");
        check("gantt repeated note replaces final note", "@startgantt\n[A] lasts 1 day\nnote bottom\nfirst\nend note\nnote bottom\nsecond\nend note\n@endgantt", 2, "notes", "1");
        check("gantt same note text on separate tasks", "@startgantt\n[A] lasts 1 day\nnote bottom\nsame\nend note\n[B] lasts 1 day\nnote bottom\nsame\nend note\n@endgantt", 4, "notes", "2");
        check("gantt preprocessed objects not definitions", "@startgantt\n!procedure $t($n)\n[$n] lasts 1 day\n!endprocedure\n$t(\"A\")\n$t(\"B\")\n@endgantt", 2);
        check("gantt BOM CRLF Unicode", "\uFEFF@startgantt\r\n[中文] lasts 1 day\r\n@endgantt", 1);
        StringBuilder ganttBoundary = new StringBuilder("@startgantt\n");
        for (int i = 0; i < 1000; i++) ganttBoundary.append("[T").append(i).append("] lasts 1 day\n");
        check("gantt 1000 task nodes", ganttBoundary + "@endgantt", 1000);
        check("gantt 1001 task nodes", ganttBoundary + "[extra] lasts 1 day\n@endgantt", 1001);
        check("gantt 1000 duplicate constraints", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n" + "[A] -> [B]\n".repeat(998) + "@endgantt", 1000, "edges", "998");
        check("gantt 1001 duplicate constraints", "@startgantt\n[A] lasts 1 day\n[B] lasts 1 day\n" + "[A] -> [B]\n".repeat(999) + "@endgantt", 1001);
        check("gantt author tasks", "@startgantt\n[A] lasts 1 day\n@endgantt", 1, "nodes", "1");
        for (String type : new String[]{"robust", "concise", "rectangle"}) {
            check("timing " + type + " track and initial change", uml(type + " A\nA is idle\n@10\nA is busy"), 3, "nodes", "1", "events", "2");
            check("timing " + type + " same timestamp is final parser identity", uml(type + " A\n@0\nA is idle\nA is busy"), 2);
        }
        check("timing initial string identity is per track", uml("robust A\nrobust B\nA is idle\nB is idle"), 4);
        check("timing same label distinct tracks", uml("robust \"same\" as A\nrobust \"same\" as B"), 2);
        check("timing state aliases are properties", uml("robust A\nA has \"idle label\" as I\nA has \"busy label\" as B\n@0\nA is I\n@10\nA is B"), 3);
        check("timing repeated initial assignment updates one object", uml("concise A\nA is idle\nA is busy"), 2);
        check("timing multiple simultaneous states are one event", uml("robust A\n@0\nA is {idle,busy}"), 2);
        check("timing binary explicit initial and samples", uml("binary B\nB is low\n@0\nB is high\n@10\nB is low"), 4, "events", "3");
        check("timing binary same timestamp replacement", uml("binary B\n@0\nB is high\nB is low"), 2);
        for (String type : new String[]{"analog", "digital"}) {
            check("timing " + type + " generated initial is not extra", uml(type + " N\n@0\nN is 5\n@10\nN is 5"), 3, "dataItems", "2");
            check("timing " + type + " authored initial remains", uml(type + " N\nN is 5\n@0\nN is 5\n@10\nN is 7"), 4, "dataItems", "3");
            check("timing " + type + " same timestamp replacement", uml(type + " N\n@0\nN is 1\nN is 2"), 2);
        }
        check("timing clock index and generated cycles not extra", uml("clock C with period 1 pulse 0.5\n@1000000"), 1, "nodes", "1", "events", "0");
        check("timing clock reference defines only author event", uml("clock C with period 10\nrobust A\n@C*3\nA is idle"), 3);
        check("timing messages preserve duplicate and self identities", uml("robust A\nrobust B\n@0\nA -> B : same\nA -> B : same\nA -> A : self"), 5, "edges", "3");
        check("timing constraints not ticks or messages", uml("robust A\n@A\n@0 <-> @10 : delay\n@0 <-> @10 : delay"), 3, "edges", "2");
        check("timing notes have no attachment edges", uml("robust A\n@0\nnote top of A : same\nnote bottom of A : same"), 3, "notes", "2", "edges", "0");
        check("timing highlight is one author annotation", uml("robust A\n@0\nhighlight 0 to 10 #yellow : span"), 2, "notes", "1");
        check("timing ticks labels and scale do not add objects", uml("title Signals\nrobust A\n@0 as :begin\n@10 as :end\nscale 1 as 50 pixels"), 1);
        check("timing BOM CRLF Unicode", "\uFEFF@startuml\r\nrobust \"中文\" as A\r\n@0\r\nA is 空闲\r\n@enduml", 2);
        check("timing mixed blocks each retain identity", uml("robust A\n@0\nA is idle") + "\n" + uml("robust A\n@0\nA is idle"), 4);
        StringBuilder timingBoundary = new StringBuilder("robust A\n");
        for (int i = 0; i < 999; i++) timingBoundary.append("@").append(i).append("\nA is idle\n");
        check("timing 1000 author track and events", uml(timingBoundary.toString()), 1000, "nodes", "1", "events", "999");
        check("timing 1001 author track and events", uml(timingBoundary + "@999\nA is idle"), 1001);
        StringBuilder timingMessages = new StringBuilder("robust A\nrobust B\n@0\n");
        timingMessages.append("A -> B : same\n".repeat(998));
        check("timing 1000 repeated messages", uml(timingMessages.toString()), 1000, "edges", "998");
        check("timing 1001 repeated messages", uml(timingMessages + "A -> B : same"), 1001);
        check("timing explicit events are not waveform fragments", uml("robust A\nA is idle\n@10\nA is busy\n@20\nA is idle"), 4, "nodes", "1", "events", "3");
        check("hcl same shape author data is not a helper", "@starthcl\na { call = fn(\"x\") literal = { \"fn()\" = [\"x\"] } }\n@endhcl", 5);
        check("hcl two authored object arguments", "@starthcl\na { call = fn({}, {}) }\n@endhcl", 5);
        check("hcl helper under an author nested object", "@starthcl\na { nested = { call = fn({ x = {} }) } }\n@endhcl", 7);
        check("hcl roots remain independent after nested data", "@starthcl\na { x = {} }\nb { x = {} }\n@endhcl", 6, "nodes", "4", "edges", "2");
        check("hcl BOM CRLF Unicode and comment", "\uFEFF@starthcl\r\n# ignored { -> }\r\nresource \"中文\" { title = \"A -> B\" }\r\n@endhcl", 1);
        check("hcl preprocessor selected branch only", "@starthcl\n!if 1\na {}\n!else\nb {}\n!endif\n@endhcl", 1);
        check("hcl mixed blocks preserve repeated model identities", "@starthcl\na {}\n@endhcl\n@startjson\n{}\n@endjson\n@starthcl\na {}\n@endhcl", 3);
        StringBuilder hclBoundary = new StringBuilder("@starthcl\n");
        for (int i = 0; i < 1000; i++) hclBoundary.append("resource \"").append(i).append("\" {}\n");
        check("hcl 1000 author roots", hclBoundary + "@endhcl", 1000, "nodes", "1000", "edges", "0");
        check("hcl 1001 author roots", hclBoundary + "extra {}\n@endhcl", 1001);
        check("hcl single author block", "@starthcl\nresource \"a\" { name = \"value\" }\n@endhcl", 1);
        check("hcl multiple roots exclude generated wrapper", "@starthcl\na {}\nb {}\n@endhcl", 2, "nodes", "2", "edges", "0");
        check("hcl nested author data", "@starthcl\na { options = { key = \"value\" } items = [{ name = \"same\" }, { name = \"same\" }] }\n@endhcl", 9, "nodes", "5", "edges", "4");
        check("hcl scalar function arguments are attributes", "@starthcl\na { value = concat(\"one\", \"two\") }\n@endhcl", 1);
        check("hcl empty call is an attribute", "@starthcl\na { value = empty() }\n@endhcl", 1);
        check("hcl authored function object argument", "@starthcl\na { value = fn({ x = \"value\" }) }\n@endhcl", 3);
        check("hcl authored function array argument", "@starthcl\na { value = fn([{ x = \"value\" }]) }\n@endhcl", 5);
        check("hcl nested function wrappers remain uncounted", "@starthcl\na { value = fn(other({ x = \"value\" })) }\n@endhcl", 3);
        check("hcl equal authored objects do not merge", "@starthcl\na { x = {} y = {} }\n@endhcl", 5);
        check("hcl function shaped authored property is still data", "@starthcl\na { x = { \"fn()\" = [] } }\n@endhcl", 5);
        check("hcl latest same block identity matches parser", "@starthcl\na { child = {} }\na {}\n@endhcl", 1);
        check("hcl different labels retain roots", "@starthcl\nresource \"a\" {}\nresource \"b\" {}\n@endhcl", 2);
        check("hcl same property repeated preserves actual objects", "@starthcl\na { x = {} x = {} }\n@endhcl", 5);
        check("hcl empty array is author data", "@starthcl\na { items = [] }\n@endhcl", 3);
        status("hcl malformed source is invalid", bytes("@starthcl\na { x = }\n@endhcl"), "invalid");
        check("json object attributes stay in their data node", "@startjson\n{\"a\":1,\"b\":true,\"text\":\"A -> B\"}\n@endjson", 1, "nodes", "1", "edges", "0");
        check("json nested records and arrays", "@startjson\n{\"a\":{},\"b\":[1,{\"x\":false}]}\n@endjson", 7, "nodes", "4", "edges", "3");
        check("json repeated equal containers keep identities", "@startjson\n[{}, {}, []]\n@endjson", 7);
        check("json scalar rows are attributes", "@startjson\n[1,true,null,\"text\"]\n@endjson", 1);
        check("json empty object is an author node", "@startjson\n{}\n@endjson", 1);
        check("json empty array is an author node", "@startjson\n[]\n@endjson", 1);
        check("json scalar has no extra wrapper", "@startjson\n42\n@endjson", 1);
        check("json null literal differs from parse failure", "@startjson\nnull\n@endjson", 1);
        check("json duplicate property containers remain separate", "@startjson\n{\"a\":{},\"a\":{}}\n@endjson", 5);
        check("yaml nested mapping and sequence", "@startyaml\na:\n  b: value\nc:\n  - one\n  - two\n@endyaml", 5, "nodes", "3", "edges", "2");
        check("yaml scalar property labels", "@startyaml\nname: Alice\nmessage: A -> B\n@endyaml", 1);
        check("mixed json yaml count both roots", "@startjson\n{\"a\":{}}\n@endjson\n@startyaml\nname: Bob\n@endyaml", 4);
        check("json repeated scalar singleton across blocks", "@startjson\nnull\n@endjson\n@startjson\nnull\n@endjson", 2);
        check("json strings and booleans have one author root", "@startjson\n\"中文 -> {}\"\n@endjson\n@startjson\ntrue\n@endjson", 2);
        check("json whitespace and CRLF preserve semantics", "\uFEFF@startjson\r\n{ \"中文\": [ {} ], \"x\": 1 }\r\n@endjson", 5);
        check("json highlight and title are metadata", "@startjson\ntitle Data\n#highlight a\n{\"a\":{}}\n@endjson", 3);
        check("json preprocessor expands structure", "@startjson\n!$x={\"a\":{}}\n$x\n@endjson", 3);
        check("yaml equal mappings in a sequence remain distinct", "@startyaml\nitems:\n  - name: same\n  - name: same\n@endyaml", 7);
        check("yaml empty mapping value is an attribute", "@startyaml\na:\n@endyaml", 1);
        check("yaml 1001 data nodes and relations", "@startyaml\n" + "- name: item\n".repeat(500) + "@endyaml", 1001);
        check("yaml 1000 across blocks", "@startyaml\n" + "- name: item\n".repeat(499) + "@endyaml\n@startyaml\nx: value\n@endyaml", 1000);
        String jsonBranches = "{},".repeat(499) + "{}";
        check("json 1001 container relation elements", "@startjson\n[" + jsonBranches + "]\n@endjson", 1001);
        check("json 1000 across blocks", "@startjson\n[" + "{},".repeat(498) + "{}]\n@endjson\n@startjson\n{}\n@endjson", 1000);
        status("json syntax failure cannot be zero", bytes("@startjson\n{broken\n@endjson"), "invalid");
        check("mindmap shared root with both branches", "@startmindmap\n* Root\n** Right\nleft side\n** Left\n@endmindmap", 5, "nodes", "3", "edges", "2");
        check("wbs tree and explicit repeated relations", "@startwbs\n* Root\n**(a) First\n**(c) Child\na --> c\na --> c\n@endwbs", 7, "nodes", "3", "edges", "4");
        check("mindmap single author root", "@startmindmap\n* Root\n@endmindmap", 1);
        check("mindmap distinct equal labels", "@startmindmap\n* same\n** same\n*** same\n** same\n@endmindmap", 7, "nodes", "4", "edges", "3");
        check("mindmap multiple roots", "@startmindmap\n* Root\n** Child\n* Other\n** Child\n@endmindmap", 6);
        check("mindmap reverse-only branch", "@startmindmap\n* Root\nleft side\n** Left\n*** Nested\n@endmindmap", 5);
        check("mindmap box styles are attributes", "@startmindmap\n* Root\n**_ unboxed\n*** boxed\n@endmindmap", 5);
        check("wbs root without children", "@startwbs\n* Root\n@endwbs", 1);
        check("wbs nested opposite directions", "@startwbs\n* Root\n**> Right\n*** Nested\n**< Left\n@endwbs", 7, "nodes", "4", "edges", "3");
        check("wbs overwritten aliases retain author nodes", "@startwbs\n* Root\n**(a) same\n**(a) same\na --> a\n@endwbs", 6, "nodes", "3", "edges", "3");
        check("wbs styled explicit self relation", "@startwbs\n* Root\n**(a) Child\na ..> a #red : label\n@endwbs", 4);
        check("wbs child to descendant relation distinct from tree edge", "@startwbs\n* Root\n**(a) A\n***(b) B\na --> b\n@endwbs", 6);
        check("mixed trees aggregate", "@startmindmap\n* Root\n** Child\n@endmindmap\n@startwbs\n* Root\n** Child\n@endwbs", 6);
        String branches = "** Child\n".repeat(499);
        check("mindmap capacity 1000", "@startmindmap\n* Root\n" + branches + "* Other\n@endmindmap", 1000);
        check("mindmap capacity 1001", "@startmindmap\n* Root\n" + branches + "** Child\n@endmindmap", 1001);
        String wbsTree = "@startwbs\n* Root\n**(a) A\n" + "** Child\n".repeat(498);
        check("wbs capacity 1000", wbsTree + "a --> a\n@endwbs", 1000);
        check("wbs capacity 1001", wbsTree + "a --> a\na --> a\n@endwbs", 1001);
        check("mindmap macro expanded children", "@startmindmap\n* Root\n!$i=0\n!while $i < 4\n** Child\n!$i=$i+1\n!endwhile\n@endmindmap", 9);
        status("wbs unresolved code remains invalid", bytes("@startwbs\n* Root\n**(a) A\na --> missing\n@endwbs"), "invalid");
        check("mixed tree and gantt retain identities", "@startmindmap\n* Root\n@endmindmap\n@startgantt\n[A] lasts 1 day\n@endgantt", 2);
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
        check("member tips count notes not layout helper", uml("class A {\nf\ng\n}\nnote right of A::f\nfirst\nend note\nnote right of A::g\nsecond\nend note"), 3,
            "nodes", "1", "notes", "2", "edges", "0");
        check("member tip update keeps semantic identity", uml("class A {\nf\n}\nnote right of A::f\nfirst\nend note\nnote right of A::f\nchanged\nend note"), 2,
            "notes", "1", "edges", "0");
        check("member tips on both sides and author relation", uml("class A {\nf\n}\nclass B\nA -[hidden]-> B\nnote left of A::f\nleft\nend note\nnote right of A::f\nright\nend note"), 5,
            "nodes", "2", "notes", "2", "edges", "1");
        check("object model", uml("object A\nobject B\nA -- B"), 3);
        check("component model", uml("[A] --> [B]"), 3);
        check("usecase model", uml("actor A\nusecase U\nA --> U"), 3);
        check("deployment model", uml("node Server {\ncomponent App\n}"), 2, "containers", "1");
        check("state model", uml("state A\nstate B\nA --> B"), 3);
        check("state transition label fragments remain one relation", uml("skinparam stateDiagramEdgeLabelStyle node\nstate A\nstate B\nA --> B: event"), 3,
            "nodes", "2", "edges", "1");
        check("state reversed transition label", uml("state A\nstate B\nA -left[node]-> B: event"), 3,
            "edges", "1");
        check("state repeated transitions retain separate identities", uml("state A\nstate B\nA -[node]-> B: event\nA -[node]-> B: event"), 4,
            "nodes", "2", "edges", "2");
        check("author association diamond is a node", uml("class A\nclass B\n<> junction\nA -- junction\njunction -- B"), 5,
            "nodes", "3", "edges", "2");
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
        check("new activity control-flow edges", uml("start\n:work;\nstop"), 5, "nodes", "3", "edges", "2");
        check("activity sequential identities", uml(":same;\n:same;\n:same;"), 5, "nodes", "3", "edges", "2");
        check("activity notes are not edges", uml("start\n:work;\nnote right: attached\nstop"), 6, "notes", "1");
        check("activity group and partition", uml("start\ngroup Outer\npartition Inner {\n:work;\n}\nend group\nstop"), 7,
            "containers", "2", "edges", "2");
        check("activity empty group note", uml("start\ngroup Empty\nnote right: note\nend group\nstop"), 5,
            "containers", "1", "notes", "1", "edges", "1");
        check("activity named swimlanes", uml("|A|\nstart\n:work;\n|B|\n:next;\n|A|\nstop"), 9,
            "containers", "2", "nodes", "4", "edges", "3");
        check("activity if merge", uml("start\nif (test) then (yes)\n:left;\nelse (no)\n:right;\nendif\nstop"), 12,
            "nodes", "6", "edges", "6");
        check("activity empty else", uml("start\nif (test) then (yes)\n:left;\nendif\nstop"), 10,
            "nodes", "5", "edges", "5");
        check("activity elseif", uml("start\nif (a) then (yes)\n:a;\nelseif (b) then (yes)\n:b;\nelse\n:c;\nendif\nstop"), 17,
            "nodes", "8", "edges", "9");
        check("activity terminal branch has no merge edge", uml("start\nif (test) then (yes)\nstop\nelse\n:right;\nendif\nstop"), 9,
            "nodes", "5", "edges", "4");
        check("activity fork join", uml("start\nfork\n:left;\nfork again\n:right;\nend fork\nstop"), 12,
            "nodes", "6", "edges", "6");
        check("activity one arm still has explicit fork join", uml("start\nfork\n:work;\nend fork\nstop"), 9,
            "nodes", "5", "edges", "4");
        check("activity fork merge", uml("start\nfork\n:left;\nfork again\n:right;\nend merge\nstop"), 12);
        check("activity split join", uml("start\nsplit\n:left;\nsplit again\n:right;\nend split\nstop"), 12);
        check("activity switch", uml("start\nswitch (value)\ncase (a)\n:left;\ncase (b)\n:right;\nendswitch\nstop"), 12);
        check("activity while", uml("start\nwhile (test) is (yes)\n:work;\nendwhile (no)\nstop"), 8,
            "nodes", "4", "edges", "4");
        check("activity while backward", uml("start\nwhile (test) is (yes)\n:work;\nbackward :back;\nendwhile (no)\nstop"), 10);
        check("activity while terminal body", uml("start\nwhile (test)\nstop\nendwhile\n:after;\nstop"), 9,
            "nodes", "5", "edges", "4");
        check("activity empty while retains self relation", uml("start\nwhile (test)\nendwhile\nstop"), 6,
            "nodes", "3", "edges", "3");
        check("activity killed while", uml("start\nwhile (test)\n:work;\nendwhile\nkill"), 6,
            "nodes", "3", "edges", "3");
        check("activity killed while retains break relation", uml("start\nwhile (test)\n:work;\nbreak\nendwhile\nkill"), 6,
            "nodes", "3", "edges", "3");
        check("activity killed while immediate break has no extra node", uml("start\nwhile (test)\nbreak\nendwhile\nkill"), 4,
            "nodes", "2", "edges", "2");
        check("activity killed while does not link following sequence", uml("start\nwhile (test)\n:work;\nbreak\nendwhile\nkill\n:separate;\nstop"), 9,
            "nodes", "5", "edges", "4");
        check("activity killed while conditional break keeps returning arm", uml("start\nwhile (test)\nif (done) then\nbreak\nelse\n:work;\nendif\nendwhile\nkill"), 9,
            "nodes", "4", "edges", "5");
        check("activity killed while distinct breaks remain distinct", uml("start\nwhile (test)\nif (done) then\n:left;\nbreak\nelse\n:right;\nbreak\nendif\nendwhile\nkill"), 11,
            "nodes", "5", "edges", "6");
        check("activity killed while group and note remain counted", uml("start\nwhile (test)\ngroup Work\n:work;\nnote right: note\nbreak\nend group\nendwhile\nkill"), 8,
            "nodes", "3", "edges", "3", "containers", "1", "notes", "1");
        check("activity nested killed whiles retain local break targets", uml("start\nwhile (outer)\nwhile (inner)\n:work;\nbreak\nendwhile\nkill\n:after inner;\nbreak\nendwhile\nkill"), 10,
            "nodes", "5", "edges", "5");
        check("activity killed while conditional backward path", uml("start\nwhile (test)\nif (done) then\nbreak\nelse\n:work;\nendif\nbackward :back;\nendwhile\nkill"), 11,
            "nodes", "5", "edges", "6");
        check("activity killed while capacity 1000", uml("start\nwhile (test)\n" + ":work;\n".repeat(498) + "break\nendwhile\nkill"), 1000,
            "nodes", "500", "edges", "500");
        check("activity killed while capacity 1001", uml("start\nwhile (test)\n" + ":work;\n".repeat(498) + "note right: note\nbreak\nendwhile\nkill"), 1001,
            "nodes", "500", "edges", "500", "notes", "1");
        check("activity repeat", uml("start\nrepeat\n:work;\nrepeat while (again)\nstop"), 10,
            "nodes", "5", "edges", "5");
        check("activity repeat named entry and backward note", uml("start\nrepeat :entry;\n:work;\nbackward :back;\nnote right: back note\nrepeat while (again)\nstop"), 13,
            "nodes", "6", "edges", "6", "notes", "1");
        check("activity connector", uml("start\n(A)\n:work;\nend"), 7, "nodes", "4", "edges", "3");
        check("activity killed path", uml(":work;\nkill\n:separate;"), 2, "nodes", "2", "edges", "0");
        check("activity both conditional paths terminate", uml("start\nif (test) then\nstop\nelse\nend\nendif"), 7,
            "nodes", "4", "edges", "3");
        check("activity nested branch and group", uml("start\ngroup Container\nif (test) then\nwhile (again)\n:work;\nendwhile\nelse\n:other;\nendif\nend group\nstop"), 16,
            "nodes", "7", "edges", "8", "containers", "1");
        for (String vertical : new String[]{"true", "false"}) {
            check("activity elseif capacity 1000 " + vertical, uml("!pragma useVerticalIf " + vertical + "\nif (a) then\nlabel target\n" + ":work;\n".repeat(495) + "note right: first\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\ngoto target\nendif"), 1000);
            check("activity elseif capacity 1001 " + vertical, uml("!pragma useVerticalIf " + vertical + "\nif (a) then\nlabel target\n" + ":work;\n".repeat(495) + "note right: first\nnote left: second\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\ngoto target\nendif"), 1001);
            status("activity forward elseif " + vertical, bytes(uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\n:first;\ngoto later\nelseif (b) then\nlabel later\n:second;\nelse\n:last;\nendif")), "unsupported");
            status("activity lane elseif " + vertical, bytes(uml("!pragma useVerticalIf " + vertical + "\n" + "|Other|\n|Lane|\nif (a) then\nlabel target\n:first;\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\nendif")), "unsupported");
            check("activity elseif to first label " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\nlabel target\n:first;\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\nendif"), 13);
            check("activity else to preceding elseif label " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\n:first;\nelseif (b) then\nlabel target\n:second;\nelse\n:last;\ngoto target\nendif"), 13);
            check("activity all later arms return to first " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\nlabel target\n:first;\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\ngoto target\nendif"), 11);
            check("activity following uses final shadow " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\nlabel target\n:first;\nelseif (b) then\nlabel target\n:second;\nelse\nlabel target\n:last;\nendif\ngoto target"), 14);
            check("activity group publishes first label " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\ngroup G\nlabel target\n:first;\nend group\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\nendif"), 14);
            check("activity label at first arm exit " + vertical, uml("!pragma useVerticalIf " + vertical + "\n" + "if (a) then\nlabel target\nelseif (b) then\n:second;\ngoto target\nelse\n:last;\nendif"), 11);
        }
        check("activity labels do not create elements", uml("start\n-[#red]-> label;\n:work;\n-> another;\nstop"), 5);
        check("activity macro expansion", uml("!$i = 0\n!while $i < 3\n:work;\n!$i = $i + 1\n!endwhile"), 5);
        check("activity capacity 1000", uml(":work;\n".repeat(500) + "note right: final note"), 1000,
            "nodes", "500", "edges", "499", "notes", "1");
        check("activity capacity 1001", uml(":work;\n".repeat(501)), 1001, "nodes", "501", "edges", "500");
        check("activity backward goto is one relation not two nodes", uml(":work;\nlabel target\n:next;\ngoto target"), 4, "nodes", "2", "edges", "2");
        check("activity labels preserve sequential edges", uml("start\nlabel first\nlabel second\n:work;\nstop"), 5, "nodes", "3", "edges", "2");
        check("activity repeated label uses last preceding target", uml("label target\n:first;\nlabel target\n:second;\ngoto target"), 4, "nodes", "2", "edges", "2");
        check("activity goto terminates its sequential path", uml("label target\n:work;\ngoto target\n:separate;\nstop"), 5, "nodes", "3", "edges", "2");
        status("activity forward goto has no resolved model target", bytes(uml(":work;\ngoto later\nlabel later\n:next;")), "unsupported");
        check("activity following binary conditional resolves known label", uml("if (test) then\nlabel target\n:work;\nelse\n:other;\nendif\ngoto target"), 9);
        status("activity zero-node goto cycle is not zero elements", bytes(uml("label target\ngoto target")), "unsupported");
        check("activity group is transparent to linear labels", uml("group Scope\nlabel target\n:work;\ngoto target\nend group"), 3, "nodes", "1", "edges", "1", "containers", "1");
        check("activity nested groups keep label identity", uml("group Outer\nlabel target\n:work;\ngroup Inner\n:next;\ngoto target\nend group\nend group"), 6, "nodes", "2", "edges", "2", "containers", "2");
        check("activity backward goto may leave a group", uml("label target\n:work;\ngroup Group\n:next;\ngoto target\nend group"), 5, "nodes", "2", "edges", "2", "containers", "1");
        check("activity later goto sees a preceding grouped label", uml("group Group\nlabel target\n:work;\nend group\n:next;\ngoto target"), 5, "nodes", "2", "edges", "2", "containers", "1");
        check("activity grouped duplicate label overrides earlier target", uml("label target\n:first;\ngroup Group\nlabel target\n:second;\nend group\ngoto target"), 5, "nodes", "2", "edges", "2", "containers", "1");
        check("activity if branch local backward goto", uml("start\nif (test) then\nlabel target\n:work;\ngoto target\nelse\n:other;\nendif\nstop"), 10, "nodes", "5", "edges", "5");
        check("activity else branch local backward goto", uml("start\nif (test) then\n:other;\nelse\nlabel target\n:work;\ngoto target\nendif\nstop"), 10, "nodes", "5", "edges", "5");
        check("activity branch-local same labels remain distinct", uml("start\nif (test) then\nlabel target\n:left;\ngoto target\nelse\nlabel target\n:right;\ngoto target\nendif\n:separate;"), 10, "nodes", "5", "edges", "5");
        check("activity while body local backward goto", uml("start\nwhile (test)\nlabel target\n:work;\ngoto target\nendwhile\nstop"), 8, "nodes", "4", "edges", "4");
        check("activity repeat body local backward goto", uml("start\nrepeat\nlabel target\n:work;\ngoto target\nrepeat while (again)\nstop"), 10, "nodes", "5", "edges", "5");
        check("activity grouped label inside a branch stays local", uml("start\nif (test) then\ngroup Local\nlabel target\n:work;\ngoto target\nend group\nelse\n:other;\nendif\nstop"), 11, "nodes", "5", "edges", "5", "containers", "1");
        check("activity sibling then label is registered before else", uml("if (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif"), 6);
        check("activity binary shadow replaces root target", uml("label target\n:first;\nif (test) then\nlabel target\n:second;\nelse\n:other;\nendif\ngoto target"), 11);
        check("activity nested binary shadow replaces enclosing branch target", uml("if (outer) then\nlabel target\n:first;\nif (inner) then\nlabel target\n:second;\nelse\n:other;\nendif\ngoto target\nelse\n:last;\nendif"), 15);
        status("activity grouped forward target remains unresolved", bytes(uml("group Group\n:work;\ngoto later\nlabel later\n:next;\nend group")), "unsupported");
        status("activity local zero-node goto cycle remains unknown", bytes(uml("if (test) then\nlabel target\ngoto target\nelse\n:work;\nendif")), "unsupported");
        check("activity fork local backward goto retains explicit join", uml("start\nfork\nlabel target\n:left;\ngoto target\nfork again\n:right;\nend fork\nstop"), 12, "nodes", "6", "edges", "6");
        check("activity switch local backward goto", uml("start\nswitch (value)\ncase (a)\nlabel target\n:left;\ngoto target\ncase (b)\n:right;\nendswitch\nstop"), 10, "nodes", "5", "edges", "5");
        check("activity unrelated nested label does not erase outer target", uml("label outer\n:first;\nif (test) then\nlabel inner\n:left;\nelse\n:right;\nendif\ngoto outer"), 11, "nodes", "5", "edges", "6");
        check("activity local label can be redefined after a nested shadow", uml("if (test) then\nlabel target\n:first;\ngroup Group\nlabel target\n:second;\nend group\ngoto target\nelse\n:other;\nendif"), 9, "nodes", "4", "edges", "4", "containers", "1");
        check("activity grouped local routing capacity 1000", uml("group Group\nlabel target\n" + ":work;\n".repeat(499) + "note right: first\ngoto target\nend group"), 1000, "nodes", "499", "edges", "499", "containers", "1", "notes", "1");
        check("activity grouped local routing capacity 1001", uml("group Group\nlabel target\n" + ":work;\n".repeat(499) + "note right: first\nnote left: second\ngoto target\nend group"), 1001, "nodes", "499", "edges", "499", "containers", "1", "notes", "2");
        check("activity repeat break reaches merge without fake activity", uml("start\nrepeat\n:work;\nbreak\nrepeat while (again)\nstop"), 12, "nodes", "6", "edges", "6");
        check("activity killed repeat retains internal break merge", uml("start\nrepeat\n:work;\nbreak\nrepeat while (again)\nkill"), 10, "nodes", "5", "edges", "5");
        check("activity killed repeat does not connect later activity", uml("start\nrepeat\n:work;\nbreak\nrepeat while (again)\nkill\n:separate;"), 11, "nodes", "6", "edges", "5");
        check("activity killed repeat preserves separate following sequence", uml("start\nrepeat\n:work;\nbreak\nrepeat while (again)\nkill\n:separate;\nstop"), 13, "nodes", "7", "edges", "6");
        check("activity killed repeat immediate break retains merge", uml("start\nrepeat\nbreak\nrepeat while (again)\nkill"), 8, "nodes", "4", "edges", "4");
        check("activity killed repeat multiple breaks retain individual edges", uml("start\nrepeat\nif (test) then\n:left;\nbreak\nelse\n:right;\nbreak\nendif\nrepeat while (again)\nkill"), 15, "nodes", "7", "edges", "8");
        check("activity killed repeat group retains container", uml("start\nrepeat\ngroup Work\n:work;\nbreak\nend group\nrepeat while (again)\nkill"), 11, "nodes", "5", "edges", "5", "containers", "1");
        check("activity killed repeat backward relation remains internal", uml("start\nrepeat\n:work;\nbreak\nbackward :back;\nrepeat while (again)\nkill"), 12, "nodes", "6", "edges", "6");
        check("activity killed repeat without break keeps no synthetic merge", uml("start\nrepeat\n:work;\nrepeat while (again)\nkill"), 8, "nodes", "4", "edges", "4");
        check("activity nested killed repeats keep separate break targets", uml("start\nrepeat\nrepeat\n:work;\nbreak\nrepeat while (inner)\nkill\n:after inner;\nbreak\nrepeat while (outer)\nkill"), 18, "nodes", "9", "edges", "9");
        check("activity killed repeat capacity 1000", uml("start\nrepeat\n" + ":work;\n".repeat(496) + "break\nrepeat while (again)\nkill"), 1000, "nodes", "500", "edges", "500");
        check("activity killed repeat capacity 1001", uml("start\nrepeat\n" + ":work;\n".repeat(496) + "note right: note\nbreak\nrepeat while (again)\nkill"), 1001, "nodes", "500", "edges", "500", "notes", "1");
        check("activity while break bypasses condition", uml("start\nwhile (again)\n:work;\nbreak\nendwhile\nstop"), 8, "nodes", "4", "edges", "4");
        check("activity immediate while break retains two distinct paths", uml("start\nwhile (again)\nbreak\nendwhile\nstop"), 6, "nodes", "3", "edges", "3");
        check("activity conditional while break", uml("start\nwhile (again)\nif (done) then\nbreak\nelse\n:work;\nendif\nendwhile\nstop"), 11, "nodes", "5", "edges", "6");
        check("activity nested while break targets nearest loop", uml("start\nwhile (outer)\nwhile (inner)\n:work;\nbreak\nendwhile\n:after inner;\nendwhile\nstop"), 13, "nodes", "6", "edges", "7");
        check("activity multiple repeat breaks share merge", uml("start\nrepeat\nif (test) then\n:left;\nbreak\nelse\n:right;\nbreak\nendif\nrepeat while (again)\nstop"), 17, "nodes", "8", "edges", "9");
        check("activity terminated fork arm has no outgoing edge", uml("start\nfork\nstop\nfork again\n:work;\nend fork\nstop"), 11, "nodes", "6", "edges", "5");
        check("activity all terminated fork retains explicit join", uml("start\nfork\nstop\nfork again\nend\nend fork\n:after;"), 10, "nodes", "6", "edges", "4");
        check("activity terminated merge arm", uml("start\nfork\nstop\nfork again\n:work;\nend merge\nstop"), 11);
        check("activity all terminated split has no exit", uml("start\nsplit\nstop\nsplit again\nend\nend split\n:separate;"), 8, "nodes", "5", "edges", "3");
        check("activity partial terminated split", uml("start\nsplit\nstop\nsplit again\n:work;\nend split\nstop"), 11);
        check("activity repeat terminated body does not connect stop to decision", uml("start\nrepeat\nstop\nrepeat while (again)\n:after;"), 9, "nodes", "5", "edges", "4");
        status("unadapted routing never returns zero", bytes("@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml"), "unsupported");
        status("mixed unsupported never returns partial count", bytes(uml("A -> B") + "\n@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml"), "unsupported");
        check("association class retains original relation", uml("class A\nclass B\nclass C\nA -- B\n(A, B) .. C"), 5,
            "nodes", "3", "edges", "2");
        check("association class implicit relation", uml("class A\nclass B\nclass C\n(A, B) .. C"), 5);
        check("association class two attached classes", uml("class A\nclass B\nclass C\nclass D\nA -- B\n(A, B) .. C\n(A, B) .. D"), 7,
            "nodes", "4", "edges", "3");
        check("association repeated author relation", uml("class A\nclass B\nclass C\nA -- B: first\nA -- B: second\n(A, B) .. C"), 6,
            "edges", "3");
        check("association note fragments are one note", uml("class A\nclass B\nclass C\nA -- B\nnote on link: one note\n(A, B) .. C"), 6,
            "notes", "1", "edges", "2");
        check("association between two relations", uml("class A\nclass B\nclass C\nclass D\nA -- B\nC -- D\n(A, B) .. (C, D)"), 7,
            "nodes", "4", "edges", "3");
        check("association second class preserves cloned base note", uml("class A\nclass B\nclass C\nclass D\nA -- B\nnote on link: base note\n(A, B) .. C\n(A, B) .. D"), 8, "nodes", "4", "edges", "3", "notes", "1");
        check("association reversed endpoints", uml("class A\nclass B\nclass C\nB -- A\n(A, B) .. C"), 5);
        check("association self relation", uml("class A\nclass C\nA -- A\n(A, A) .. C"), 4);
        check("association note on author attachment", uml("class A\nclass B\nclass C\nA -- B\n(A, B) .. C\nnote on link: attachment"), 6, "notes", "1");
        check("association author hidden relation remains counted", uml("class A\nclass B\nclass C\nA -[hidden]- B\n(A, B) .. C"), 5);
        for (int edges : new int[] { 996, 997 }) {
            check("association capacity " + (edges + 4), uml("class A\nclass B\nclass C\n" + "A -- B\n".repeat(edges) + "(A, B) .. C"), edges + 4);
        }
        check("state dense repeated transition identities never use time", uml("state A\nstate B\n" + "A -[node]-> B: same label\n".repeat(998)), 1000, "nodes", "2", "edges", "998");
        check("activity immediate repeat break has no artificial node", uml("start\nrepeat\nbreak\nrepeat while (again)\nstop"), 10, "nodes", "5", "edges", "5");
        check("activity break through group retains container", uml("start\nwhile (again)\ngroup Work\n:work;\nbreak\nend group\nendwhile\nstop"), 9, "nodes", "4", "edges", "4", "containers", "1");
        System.out.println("Passed " + passed + " actual parser cases");
    }
}
