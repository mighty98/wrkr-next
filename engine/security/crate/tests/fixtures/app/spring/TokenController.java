package app.web;

import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import com.auth0.jwt.interfaces.DecodedJWT;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jwts;

public class TokenController {
    public String partner(String assertion) {
        DecodedJWT jwt = JWT.decode(assertion);
        return jwt.getSubject();
    }

    public String checked(String assertion, Algorithm alg) {
        JWT.require(alg).build().verify(assertion);
        return JWT.decode(assertion).getSubject();
    }

    public String feed(String assertion) {
        Claims claims = Jwts.parserBuilder().build().parseClaimsJwt(assertion).getBody();
        return claims.getSubject();
    }
}
