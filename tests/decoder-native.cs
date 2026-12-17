// Optional integration harness. Compile with native/Decoder.cs; do not ship an exe.
public static class DecoderTest
{
    public static void Main(string[] args) {
        if (args.Length > 2) GlideDecoder.Run(args[0], args[1], args[2]);
        else GlideDecoder.Run(args[0]);
    }
}
