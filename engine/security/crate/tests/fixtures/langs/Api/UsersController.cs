using System.Data.SqlClient;
using Microsoft.AspNetCore.Mvc;

namespace Shop.Api
{
    [ApiController]
    [Route("users")]
    public class UsersController : ControllerBase
    {
        private readonly SqlConnection _db;

        public UsersController(SqlConnection db) { _db = db; }

        [HttpGet("search")]
        public IActionResult Search([FromQuery] string name)
        {
            var cmd = new SqlCommand($"SELECT id, email FROM users WHERE name = '{name}'", _db);
            return Ok(cmd.ExecuteScalar());
        }

        [HttpGet("by-email")]
        public IActionResult ByEmail([FromQuery] string email)
        {
            var cmd = new SqlCommand("SELECT id FROM users WHERE email = @email", _db);
            cmd.Parameters.AddWithValue("@email", email);
            return Ok(cmd.ExecuteScalar());
        }
    }
}
