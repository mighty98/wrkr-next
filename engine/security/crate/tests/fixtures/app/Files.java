import javax.servlet.http.*;
import java.sql.*;

public class Files extends HttpServlet {
    // VULN sql-injection
    public void doGet(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String user = request.getParameter("user");
        Connection c = DriverManager.getConnection("jdbc:h2:mem:");
        Statement st = c.createStatement();
        st.executeQuery("SELECT * FROM t WHERE u = '" + user + "'");
        // SAFE prepared
        PreparedStatement ps = c.prepareStatement("SELECT * FROM t WHERE u = ?");
        ps.setString(1, user);
        ps.executeQuery();
        // SAFE: html-encoded output
        response.getWriter().println(org.owasp.esapi.ESAPI.encoder().encodeForHTML(user));
        // VULN xss
        response.getWriter().println("<p>" + user + "</p>");
        // VULN weak hash
        byte[] passwordHash = java.security.MessageDigest.getInstance("MD5").digest(user.getBytes());
    }

    // SAFE: MD5 as a cache key is not a security use
    static String cacheKey(String url) throws Exception {
        return new java.math.BigInteger(1, java.security.MessageDigest.getInstance("MD5").digest(url.getBytes())).toString(16);
    }
}
