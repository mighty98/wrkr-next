package app.web;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

@RestController
public class DocsController {
    private final Path root = Path.of("/srv/docs");
    private final HttpClient http = HttpClient.newHttpClient();

    @GetMapping("/docs/read")
    public String read(String name) throws Exception {
        return Files.readString(root.resolve(name));
    }

    @PostMapping("/docs/upload")
    public String upload(MultipartFile file) throws Exception {
        file.transferTo(root.resolve(file.getOriginalFilename()));
        return "ok";
    }

    @PostMapping("/docs/unzip")
    public String unzip(MultipartFile file) throws Exception {
        try (ZipInputStream zip = new ZipInputStream(file.getInputStream())) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                Files.copy(zip, root.resolve(entry.getName()));
            }
        }
        return "ok";
    }

    @GetMapping("/preview")
    public String preview(String url) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(url)).build();
        return http.send(req, HttpResponse.BodyHandlers.ofString()).body();
    }

    @GetMapping("/matters")
    public String matter(String id) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create("https://api.internal/matters/" + id)).build();
        return http.send(req, HttpResponse.BodyHandlers.ofString()).body();
    }
}
